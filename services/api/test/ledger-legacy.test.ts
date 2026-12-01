// @vitest-environment node
// Spec 03 PR 3b-3 part 2: the deprecated schedule routes over several venue days. Publish covers every day holding
// drafts and a repeat is safe; a PATCH to another day moves the slot there; clear empties every day; generate plans one
// day per request and a PATCH never picks a court.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadLedger, tournamentToken } from '../src/schedule/ledger-store';
import { startHarness, type Harness, type TestUser } from './support/harness';
import { cmd, expectStatus, generate, getMatch, playable, workspace } from './support/workspace';

let h: Harness;
let owner: TestUser;
let orgId: string;

beforeAll(async () => {
  h = await startHarness();
  owner = await h.user('ledger-legacy-owner');
  orgId = await h.org(owner);
});

afterAll(async () => {
  await h.close();
});

const [D1, D2] = ['2026-12-05', '2026-12-06'];

let cup = 0;
const setup = async (): Promise<{ t: string; venueId: string; courts: string[]; categoryId: string; matches: string[] }> => {
  const venueId = expectStatus(await h.call<{ id: string }>('POST', `/v1/orgs/${orgId}/venues`, { token: owner.token, body: { name: 'Legacy Hall', timezone: 'UTC' }, headers: cmd() }), 201).body.id;
  for (const n of [1, 2]) expectStatus(await h.call('POST', `/v1/orgs/${orgId}/venues/${venueId}/courts`, { token: owner.token, body: { name: `Court ${n}`, number: n }, headers: cmd() }), 201);
  cup += 1;
  const t = (await h.tournament(owner, orgId, { name: `Legacy Cup ${cup}` })).id;
  expectStatus(await h.call('PUT', `/v1/tournaments/${t}/venue`, { token: owner.token, body: { venueId }, headers: cmd() }), 200);
  const courts = expectStatus(await h.call<{ courts: { id: string; number: number }[] }>('GET', `/v1/orgs/${orgId}/venues/${venueId}`, { token: owner.token }), 200)
    .body.courts.sort((a, b) => a.number - b.number)
    .map((c) => c.id);
  const ws = await workspace(h, owner, t, 4);
  return { t, venueId, courts, categoryId: ws.categoryId, matches: playable(await generate(h, owner, ws)).map((m) => m.id) };
};

const patch = async (t: string, matchId: string, body: Record<string, unknown>) => {
  const current = await getMatch(h, owner, t, matchId);
  return h.call<{ code?: string; plannedStartAt?: string | null; plannedCourtId?: string | null }>('PATCH', `/v1/tournaments/${t}/matches/${matchId}/schedule`, { token: owner.token, body, headers: cmd(current.version) });
};

const ledgerOf = async (venueId: string, day: string) => (await loadLedger(h.runtime.deps.table, venueId, day)).ledger;

const ownSlots = async (venueId: string, day: string, t: string): Promise<string[]> => {
  const ledger = await ledgerOf(venueId, day);
  return Object.keys(ledger.slots).filter((id) => ledger.slots[id].owner === tournamentToken(t));
};

const publish = (t: string, scheduleVersion: number) =>
  h.call<{ code?: string; publishedCount: number; scheduleVersion: number }>('POST', `/v1/tournaments/${t}/schedule/publish`, { token: owner.token, body: { scheduleVersion }, headers: cmd() });

describe('deprecated schedule routes over venue days', () => {
  it('publishes every day holding drafts, one version up per day, and a repeat is safe', async () => {
    const { t, venueId, courts, matches } = await setup();
    expectStatus(await patch(t, matches[0]!, { plannedStartAt: `${D2}T09:00:00Z`, plannedCourtId: courts[0] }), 200);
    expectStatus(await patch(t, matches[1]!, { plannedStartAt: `${D1}T09:00:00Z`, plannedCourtId: courts[1] }), 200);
    const before = [(await ledgerOf(venueId, D1)).version, (await ledgerOf(venueId, D2)).version];

    // scheduleVersion is accepted, ignored and sent back.
    expect(expectStatus(await publish(t, 99), 200).body).toMatchObject({ publishedCount: 2, scheduleVersion: 99 });
    const after = [await ledgerOf(venueId, D1), await ledgerOf(venueId, D2)];
    expect(after.map((l) => l.version)).toEqual(before.map((v) => v + 1));
    expect(after[0].slots[matches[1]!]?.flags).toContain('P');
    expect(after[1].slots[matches[0]!]?.flags).toContain('P');
    expect(await getMatch(h, owner, t, matches[0]!)).toMatchObject({ scheduleStatus: 'published' });
    expect((await publish(t, 1)).body.code).toBe('NO_DRAFT_SCHEDULE');
  });

  it('moves a match to another day, keeps its court when none is sent, and refuses a time without a court', async () => {
    const { t, venueId, courts, matches } = await setup();
    expect((await patch(t, matches[0]!, { plannedStartAt: `${D1}T09:00:00Z` })).body.code).toBe('COURT_REQUIRED');
    expect((await patch(t, matches[0]!, { plannedCourtId: courts[0] })).body.code).toBe('TIME_REQUIRED');
    expectStatus(await patch(t, matches[0]!, { plannedStartAt: `${D1}T09:00:00Z`, plannedCourtId: courts[1], lockedTime: true }), 200);
    // Seconds round up to the minute the ledger plans in.
    const moved = expectStatus(await patch(t, matches[0]!, { plannedStartAt: `${D2}T10:00:30Z` }), 200).body;
    expect(moved).toMatchObject({ plannedStartAt: `${D2}T10:01:00.000Z`, plannedCourtId: courts[1], lockedTime: true });
    expect(await ownSlots(venueId, D1, t)).not.toContain(matches[0]);
    expect(await ownSlots(venueId, D2, t)).toContain(matches[0]);
    // A court alone on a planned match keeps its time and moves the court.
    expect(expectStatus(await patch(t, matches[0]!, { plannedCourtId: courts[0] }), 200).body).toMatchObject({ plannedStartAt: `${D2}T10:01:00.000Z`, plannedCourtId: courts[0] });
  });

  it('clears every day, published slots only with includePublished', async () => {
    const { t, venueId, courts, matches } = await setup();
    expectStatus(await patch(t, matches[0]!, { plannedStartAt: `${D1}T09:00:00Z`, plannedCourtId: courts[0] }), 200);
    expectStatus(await publish(t, 1), 200);
    expectStatus(await patch(t, matches[1]!, { plannedStartAt: `${D2}T09:00:00Z`, plannedCourtId: courts[0] }), 200);
    expectStatus(await h.call('DELETE', `/v1/tournaments/${t}/schedule`, { token: owner.token, headers: cmd() }), 204);
    expect([await ownSlots(venueId, D1, t), await ownSlots(venueId, D2, t)]).toEqual([[matches[0]], []]);
    expectStatus(await h.call('DELETE', `/v1/tournaments/${t}/schedule?includePublished=true`, { token: owner.token, headers: cmd() }), 204);
    expect(await ownSlots(venueId, D1, t)).toEqual([]);
    expect(await getMatch(h, owner, t, matches[0]!)).toMatchObject({ plannedStartAt: null, scheduleStatus: null });
  });

  it('generates one venue day per request', async () => {
    const { t, courts, categoryId } = await setup();
    const body = { categoryIds: [categoryId], courtIds: courts, startTime: `${D1}T09:00:00Z`, matchDurationMinutes: 30 };
    expect((await h.call<{ code: string }>('POST', `/v1/tournaments/${t}/schedule`, { token: owner.token, body: { ...body, endTime: `${D2}T09:00:00Z` }, headers: cmd() })).body.code).toBe('MULTI_DAY_NOT_SUPPORTED');
    // Ending at midnight is still the same day.
    expect(expectStatus(await h.call<{ scheduledCount: number }>('POST', `/v1/tournaments/${t}/schedule`, { token: owner.token, body: { ...body, endTime: `${D2}T00:00:00Z` }, headers: cmd() }), 200).body.scheduledCount).toBe(3);
  });
});
