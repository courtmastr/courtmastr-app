// @vitest-environment node
// The org change feed (ARCH-09): table changes of an org's tournaments become OrgEvent items (creates, updates,
// deletes), redelivered batches rewrite the same items, a tournament without an org writes nothing, and
// GET /orgs/{orgId}/events pages through them with a cursor, handing out only settled events.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness, type PartnerKey, type TestUser } from '../../api/test/support/harness';
import { changesOf, orgEventOf, writeOrgEvents, type TableChange } from '../src';

let h: Harness;
let admin: TestUser;
let orgId: string;
let tournamentId: string;
let read: PartnerKey;

beforeAll(async () => {
  h = await startHarness();
  admin = await h.user('feedAdmin');
  orgId = await h.org(admin);
  tournamentId = (await h.tournament(admin, orgId)).id;
  read = await h.partnerKey(admin, orgId, 'read', 'Feed reader');
});

afterAll(async () => {
  await h.close();
});

const change = (sequenceNumber: string, createdAt: string, newImage?: Record<string, unknown>, oldImage?: Record<string, unknown>): TableChange => ({
  sequenceNumber,
  createdAt,
  keys: { PK: String((newImage ?? oldImage)?.PK), SK: String((newImage ?? oldImage)?.SK) },
  ...(newImage ? { newImage } : {}),
  ...(oldImage ? { oldImage } : {}),
});

describe('org change feed (ARCH-09)', () => {
  it('maps table changes to events', () => {
    const reg = { PK: `TOURN#${tournamentId}`, SK: 'REG#r1', type: 'Registration', id: 'r1' };
    expect(orgEventOf(change('1', '2026-11-27T10:00:00.000Z', reg))).toMatchObject({ entityType: 'registration', entityId: 'r1', op: 'created' });
    expect(orgEventOf(change('2', '2026-11-27T10:00:00.000Z', reg, reg))).toMatchObject({ op: 'updated' });
    expect(orgEventOf(change('3', '2026-11-27T10:00:00.000Z', undefined, reg))).toMatchObject({ op: 'deleted' });
    const match = { PK: `TOURN#${tournamentId}#BRKT`, SK: 'MS#x', type: 'MatchState', apiMatchId: 'm1' };
    expect(orgEventOf(change('4', '2026-11-27T10:00:00.000Z', match))).toMatchObject({ entityType: 'match', entityId: 'm1' });
    expect(orgEventOf(change('5', '2026-11-27T10:00:00.000Z', { PK: 'GPLAYER#p', SK: 'PROFILE', type: 'GlobalPlayer', id: 'p' }))).toBeNull();
    // Stream records carry their creation time.
    const [decoded] = changesOf({ Records: [{ dynamodb: { SequenceNumber: '9', ApproximateCreationDateTime: 1_700_000_000, Keys: { PK: { S: 'TOURN#t' }, SK: { S: 'X' } } } }] });
    expect(decoded.createdAt).toBe('2023-11-14T22:13:20.000Z');
  });

  it('writes events once per stream record and serves them settled, in order, with a cursor', async () => {
    const table = h.runtime.deps.table;
    const now = h.clock.now();
    const earlier = new Date(now.getTime() - 60_000).toISOString();
    const recent = new Date(now.getTime() - 1_000).toISOString();
    const base = { PK: `TOURN#${tournamentId}`, type: 'Registration' };
    const batch = [
      change('100', earlier, { ...base, SK: 'REG#a', id: 'regA' }),
      change('101', earlier, { ...base, SK: 'REG#b', id: 'regB' }),
      change('102', earlier, undefined, { ...base, SK: 'REG#c', id: 'regC' }),
      change('103', recent, { ...base, SK: 'REG#d', id: 'regD' }),
      change('104', earlier, { PK: 'TOURN#no-org-tournament', SK: 'REG#z', type: 'Registration', id: 'regZ' }),
    ];
    expect(await writeOrgEvents(table, batch, now)).toBe(4);
    // A redelivered batch rewrites the same items.
    await writeOrgEvents(table, batch, now);

    const path = `/v1/orgs/${orgId}/events`;
    const first = await h.call<{ items: { eventKey: string; type: string; entityId: string }[]; nextCursor: string }>('GET', `${path}?limit=2`, { token: read.token });
    expect(first.status).toBe(200);
    expect(first.body.items.map((e) => [e.type, e.entityId])).toEqual([
      ['registration.created', 'regA'],
      ['registration.created', 'regB'],
    ]);
    const second = await h.call<{ items: { type: string; entityId: string }[]; nextCursor: string }>('GET', `${path}?limit=10&after=${first.body.nextCursor}`, { token: read.token });
    // regD is not settled yet, so the feed stops before it.
    expect(second.body.items.map((e) => [e.type, e.entityId])).toEqual([['registration.deleted', 'regC']]);
    const empty = await h.call<{ items: unknown[]; nextCursor: string }>('GET', `${path}?after=${second.body.nextCursor}`, { token: read.token });
    expect(empty.body.items).toEqual([]);

    h.clock.advance(30);
    const later = await h.call<{ items: { entityId: string }[] }>('GET', `${path}?after=${empty.body.nextCursor}`, { token: read.token });
    expect(later.body.items.map((e) => e.entityId)).toEqual(['regD']);

    const filtered = await h.call<{ items: unknown[] }>('GET', `${path}?entityType=match`, { token: read.token });
    expect(filtered.body.items).toEqual([]);
    expect((await h.call('GET', `${path}?after=not-a-cursor`, { token: read.token })).status).toBe(400);
  });
});
