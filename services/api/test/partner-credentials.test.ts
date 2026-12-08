// @vitest-environment node
// Partner API keys (INT-01, INT-02, #232): credential lifecycle (create, list, rotate, revoke), authentication of
// `Authorization: Bearer cmk_...` at the API function and at the gateway REQUEST authorizer, the partner allow-list
// (own org only, read < sync < manage scopes, default deny), the audit actor, the per-credential quota, and the rule that a
// secret or its hash never appears in a read, an item other than the secret item, or a log line.
import { createHash } from 'node:crypto';
import { OPERATIONS, type OperationAuthz, type OperationId } from '@courtmastr/api-schema';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decideAccess } from '../src/authorizers/request-authorizer';
import { keys } from '../src/data/keys';
import { PARTNER_FORBIDDEN_ROUTES } from '../src/middleware/authorize';
import { PARTNER_RATE_LIMIT } from '../src/middleware/rate-limit';
import { redactText } from '../src/logging';
import { hashPartnerSecret, parsePartnerKey, partnerKeyModeFor, storedScope } from '../src/partner/credentials';
import { startHarness, uuid, type Harness, type PartnerKey, type TestUser } from './support/harness';

const operations = OPERATIONS as Record<OperationId, OperationAuthz>;

interface World {
  readonly adminA: TestUser;
  readonly organizerA: TestUser;
  readonly adminB: TestUser;
  readonly platformAdmin: TestUser;
  readonly orgA: string;
  readonly orgB: string;
  readonly tournamentA: string;
  readonly tournamentB: string;
  readonly readA: PartnerKey;
  readonly writeA: PartnerKey;
  readonly writeB: PartnerKey;
}

let h: Harness;
let w: World;
/** Every plain key issued in this suite, to prove none of them is ever stored or logged. */
const issuedTokens: string[] = [];

const issue = async (admin: TestUser, orgId: string, scope: 'read' | 'sync' | 'manage', name?: string): Promise<PartnerKey> => {
  const key = await h.partnerKey(admin, orgId, scope, name);
  issuedTokens.push(key.token);
  return key;
};

const secretOf = (token: string): string => {
  const parsed = parsePartnerKey(token);
  if (!parsed) throw new Error('not a partner key');
  return parsed.secret;
};

const categoryBody = { name: 'Partner MS', type: 'singles', gender: 'men', ageGroup: 'open', format: 'single_elimination' };

beforeAll(async () => {
  h = await startHarness();
  const adminA = await h.user('adminA');
  const organizerA = await h.user('organizerA');
  const adminB = await h.user('adminB');
  const platformAdmin = await h.user('platform', { groups: ['admin'] });
  const orgA = await h.org(adminA, [{ user: organizerA, role: 'organizer' }]);
  const orgB = await h.org(adminB);
  const tournamentA = (await h.tournament(adminA, orgA)).id;
  const tournamentB = (await h.tournament(adminB, orgB)).id;
  w = {
    adminA,
    organizerA,
    adminB,
    platformAdmin,
    orgA,
    orgB,
    tournamentA,
    tournamentB,
    readA: await issue(adminA, orgA, 'read', 'CourtReserve read'),
    writeA: await issue(adminA, orgA, 'manage', 'CourtReserve write'),
    writeB: await issue(adminB, orgB, 'manage', 'Other facility'),
  };
});

afterAll(async () => {
  await h.close();
});

describe('partner credential management (org admins only)', () => {
  it('returns the key once, in the documented format, and stores only a SHA-256 hash of the secret', async () => {
    const res = await h.call<{ credential: Record<string, unknown>; token: string }>('POST', `/v1/orgs/${w.orgA}/partner-credentials`, {
      token: w.adminA.token,
      body: { name: 'Format check', scope: 'read' },
    });
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    issuedTokens.push(res.body.token);
    // Local and staging issue test keys; prod issues live keys.
    expect(res.body.token.startsWith(`cmk_test_${String(res.body.credential.id)}.`)).toBe(true);
    const parsed = parsePartnerKey(res.body.token);
    expect(parsed?.mode).toBe('test');
    expect(parsed?.credentialId).toBe(res.body.credential.id);
    // 32 random bytes, base64url.
    expect(Buffer.from(parsed?.secret ?? '', 'base64url').length).toBeGreaterThanOrEqual(32);
    expect(res.body.credential).toEqual({
      id: expect.any(String),
      orgId: w.orgA,
      name: 'Format check',
      scope: 'read',
      status: 'active',
      mode: 'test',
      createdBy: w.adminA.id,
      createdAt: expect.any(String),
    });

    const secretItem = await h.runtime.deps.table.get(keys.partnerSecret(String(res.body.credential.id)), { consistent: true });
    expect(secretItem?.secretHash).toBe(createHash('sha256').update(parsed?.secret ?? '').digest('hex'));
    expect(secretItem).toMatchObject({ orgId: w.orgA, scope: 'read' });
  });

  it('lists metadata only: no secret, hash or token in the list', async () => {
    const res = await h.call<{ items: Record<string, unknown>[] }>('GET', `/v1/orgs/${w.orgA}/partner-credentials`, { token: w.adminA.token });
    expect(res.status).toBe(200);
    expect(res.body.items.map((c) => c.id)).toEqual(expect.arrayContaining([w.readA.id, w.writeA.id]));
    expect(res.body.items.every((c) => c.orgId === w.orgA)).toBe(true);
    const allowed = new Set(['id', 'orgId', 'name', 'scope', 'status', 'mode', 'createdBy', 'createdAt', 'rotatedAt', 'revokedAt', 'revokedBy']);
    for (const item of res.body.items) expect(Object.keys(item).filter((k) => !allowed.has(k))).toEqual([]);
    const text = JSON.stringify(res.body);
    for (const token of issuedTokens) {
      expect(text).not.toContain(secretOf(token));
      expect(text).not.toContain(hashPartnerSecret(secretOf(token)));
    }
    expect(text).not.toMatch(/secretHash|"token"|"secret"/);
  });

  it('refuses everyone but an admin of that org', async () => {
    const path = `/v1/orgs/${w.orgA}/partner-credentials`;
    const body = { name: 'Nope', scope: 'manage' };
    for (const actor of [w.organizerA, w.adminB, w.platformAdmin]) {
      expect((await h.call('POST', path, { token: actor.token, body })).status).toBe(403);
      expect((await h.call('GET', path, { token: actor.token })).status).toBe(403);
      expect((await h.call('POST', `${path}/${w.readA.id}/rotate`, { token: actor.token })).status).toBe(403);
      expect((await h.call('DELETE', `${path}/${w.readA.id}`, { token: actor.token })).status).toBe(403);
    }
    expect((await h.call('POST', path, { body })).status).toBe(401);
    // An admin of org B cannot reach a credential of org A through its own org path either.
    expect((await h.call('POST', `/v1/orgs/${w.orgB}/partner-credentials/${w.readA.id}/rotate`, { token: w.adminB.token })).status).toBe(404);
    expect((await h.call('DELETE', `/v1/orgs/${w.orgB}/partner-credentials/${w.readA.id}`, { token: w.adminB.token })).status).toBe(404);
    expect((await h.call('GET', `/v1/orgs/${w.orgA}/tournaments`, { token: w.readA.token })).status).toBe(200);
  });

  it('validates the body (closed schema, known scope)', async () => {
    const path = `/v1/orgs/${w.orgA}/partner-credentials`;
    expect((await h.call('POST', path, { token: w.adminA.token, body: { name: 'x', scope: 'admin' } })).status).toBe(400);
    expect((await h.call('POST', path, { token: w.adminA.token, body: { name: 'x', scope: 'read', orgId: w.orgB } })).status).toBe(400);
    expect((await h.call('POST', path, { token: w.adminA.token, body: { scope: 'read' } })).status).toBe(400);
  });

  it('writes an org audit entry with the admin as actor, never the key', async () => {
    const items = await h.runtime.deps.table.queryAll({ KeyConditionExpression: 'PK = :pk', ExpressionAttributeValues: { ':pk': keys.orgLogPartition(w.orgA) } });
    const created = items.filter((i) => i.action === 'partner_credential_create');
    expect(created.map((i) => i.entityId)).toEqual(expect.arrayContaining([w.readA.id, w.writeA.id]));
    expect(created.every((i) => i.actorId === w.adminA.id && i.actorRole === 'org:admin' && i.entityType === 'partner_credential')).toBe(true);
  });
});

describe('partner key authentication', () => {
  it('lets a partner key call protected read endpoints of its org', async () => {
    const tournaments = await h.call<{ items: { id: string }[] }>('GET', `/v1/orgs/${w.orgA}/tournaments`, { token: w.readA.token });
    expect(tournaments.status).toBe(200);
    expect(tournaments.body.items.map((t) => t.id)).toContain(w.tournamentA);
    expect((await h.call('GET', `/v1/orgs/${w.orgA}`, { token: w.readA.token })).status).toBe(200);
    expect((await h.call<{ id: string }>('GET', `/v1/tournaments/${w.tournamentA}`, { token: w.readA.token })).body.id).toBe(w.tournamentA);
    for (const path of ['categories', 'courts', 'players', 'registrations', 'matches', 'schedule', 'leaderboard']) {
      expect((await h.call('GET', `/v1/tournaments/${w.tournamentA}/${path}`, { token: w.readA.token })).status, path).toBe(200);
    }
    // A write key reads too.
    expect((await h.call('GET', `/v1/tournaments/${w.tournamentA}/categories`, { token: w.writeA.token })).status).toBe(200);
  });

  it('answers 401 for malformed and unknown keys', async () => {
    const path = `/v1/orgs/${w.orgA}/tournaments`;
    const secret = secretOf(w.readA.token);
    const candidates = [
      'cmk_',
      'cmk_nodot',
      `cmk_${w.readA.id}`,
      `cmk_${w.readA.id}.`,
      `cmk_${w.readA.id}.short`,
      `cmk_${w.readA.id}.${secret}.extra`,
      `cmk_${w.readA.id}.${secret}x`,
      `cmk_${w.readA.id}.${secret.slice(0, -1)}${secret.endsWith('A') ? 'B' : 'A'}`,
      `cmk_NOSUCHCREDENTIAL0000000000.${secret}`,
      `cmk_../${w.readA.id}.${secret}`,
      // The secret of one credential under the id of another.
      `cmk_${w.writeA.id}.${secret}`,
      `CMK_${w.readA.id}.${secret}`,
      secret,
      `cmk_${w.readA.id}.${'A'.repeat(400)}`,
    ];
    for (const token of candidates) {
      const res = await h.call('GET', path, { token });
      expect(res.status, token.slice(0, 40)).toBe(401);
    }
    // The key works unchanged afterwards.
    expect((await h.call('GET', path, { token: w.readA.token })).status).toBe(200);
  });

  it('answers 401 immediately for a rotated-out secret, and the new one works', async () => {
    const key = await issue(w.adminA, w.orgA, 'read', 'Rotating');
    const path = `/v1/orgs/${w.orgA}/tournaments`;
    expect((await h.call('GET', path, { token: key.token })).status).toBe(200);

    const rotated = await h.call<{ credential: Record<string, unknown>; token: string }>('POST', `/v1/orgs/${w.orgA}/partner-credentials/${key.id}/rotate`, { token: w.adminA.token });
    expect(rotated.status).toBe(200);
    expect(rotated.headers.get('cache-control')).toBe('no-store');
    issuedTokens.push(rotated.body.token);
    expect(rotated.body.token).not.toBe(key.token);
    expect(parsePartnerKey(rotated.body.token)?.credentialId).toBe(key.id);
    expect(rotated.body.credential).toMatchObject({ id: key.id, status: 'active', rotatedAt: expect.any(String) });

    expect((await h.call('GET', path, { token: key.token })).status).toBe(401);
    expect((await h.call('GET', path, { token: rotated.body.token })).status).toBe(200);
  });

  it('answers 401 immediately for a revoked key, keeps the metadata, and deletes the hash', async () => {
    const key = await issue(w.adminA, w.orgA, 'manage', 'Revoked');
    const path = `/v1/tournaments/${w.tournamentA}/categories`;
    expect((await h.call('GET', path, { token: key.token })).status).toBe(200);

    expect((await h.call('DELETE', `/v1/orgs/${w.orgA}/partner-credentials/${key.id}`, { token: w.adminA.token })).status).toBe(204);
    expect((await h.call('GET', path, { token: key.token })).status).toBe(401);
    expect((await h.call('POST', path, { token: key.token, body: categoryBody })).status).toBe(401);
    expect(await h.runtime.deps.table.get(keys.partnerSecret(key.id), { consistent: true })).toBeUndefined();

    const list = await h.call<{ items: Record<string, unknown>[] }>('GET', `/v1/orgs/${w.orgA}/partner-credentials`, { token: w.adminA.token });
    expect(list.body.items.find((c) => c.id === key.id)).toMatchObject({ status: 'revoked', revokedBy: w.adminA.id, revokedAt: expect.any(String) });
    // Revoking again is a no-op; a revoked credential cannot be rotated back to life.
    expect((await h.call('DELETE', `/v1/orgs/${w.orgA}/partner-credentials/${key.id}`, { token: w.adminA.token })).status).toBe(204);
    const rotate = await h.call<{ code: string }>('POST', `/v1/orgs/${w.orgA}/partner-credentials/${key.id}/rotate`, { token: w.adminA.token });
    expect(rotate.status).toBe(409);
    expect(rotate.body.code).toBe('PARTNER_CREDENTIAL_REVOKED');
    expect((await h.call('GET', path, { token: key.token })).status).toBe(401);
    expect((await h.call('POST', `/v1/orgs/${w.orgA}/partner-credentials/no-such-credential/rotate`, { token: w.adminA.token })).status).toBe(404);
  });

  it('never accepts a partner key as a user or volunteer credential, nor a JWT on behalf of a partner', async () => {
    // Operations without the partnerKey scheme refuse the key before any lookup.
    expect((await h.call('GET', '/v1/me', { token: w.writeA.token })).status).toBe(401);
    expect((await h.call('GET', '/v1/tournaments', { token: w.writeA.token })).status).toBe(401);
    expect((await h.call('GET', '/v1/volunteer-sessions/current', { token: w.writeA.token })).status).toBe(401);
  });
});

describe('partner authorization (allow-list, default deny)', () => {
  it('refuses another org for reads and writes exactly like a user of another org (403)', async () => {
    const asUser = await h.call<{ code: string }>('GET', `/v1/tournaments/${w.tournamentB}`, { token: w.adminA.token });
    for (const key of [w.readA, w.writeA]) {
      const read = await h.call<{ code: string }>('GET', `/v1/tournaments/${w.tournamentB}`, { token: key.token });
      expect(read.status).toBe(asUser.status);
      expect(read.status).toBe(403);
      expect(read.body.code).toBe(asUser.body.code);
      expect((await h.call('GET', `/v1/orgs/${w.orgB}`, { token: key.token })).status).toBe(403);
      expect((await h.call('GET', `/v1/orgs/${w.orgB}/tournaments`, { token: key.token })).status).toBe(403);
      expect((await h.call('GET', `/v1/tournaments/${w.tournamentB}/registrations`, { token: key.token })).status).toBe(403);
      expect((await h.call('POST', `/v1/tournaments/${w.tournamentB}/categories`, { token: key.token, body: categoryBody })).status).toBe(403);
      expect((await h.call('PATCH', `/v1/tournaments/${w.tournamentB}`, { token: key.token, body: { description: 'x' } })).status).toBe(403);
      // A tournament in the other org cannot be created by naming that org in the body.
      const create = await h.call('POST', '/v1/tournaments', {
        token: key.token,
        body: { name: 'Cross org', format: 'round_robin', startDate: '2026-12-10T09:00:00Z', endDate: '2026-12-11T18:00:00Z', orgId: w.orgB },
      });
      expect(create.status).toBe(403);
      // Unknown tournaments answer like a foreign one (no existence oracle).
      expect((await h.call('GET', '/v1/tournaments/no-such-tournament', { token: key.token })).status).toBe(403);
    }
    expect((await h.call('GET', `/v1/tournaments/${w.tournamentA}`, { token: w.writeB.token })).status).toBe(403);
    expect((await h.call('GET', `/v1/tournaments/${w.tournamentB}`, { token: w.writeB.token })).status).toBe(200);
  });

  it('lets scope sync do facility sync writes but no organizer-only writes (ARCH-02)', async () => {
    const sync = await issue(w.adminA, w.orgA, 'sync', 'CourtReserve sync');
    const t = (await h.call<{ id: string }>('POST', '/v1/tournaments', {
      token: sync.token,
      body: { name: 'Synced event', format: 'single_elimination', startDate: '2026-12-10T09:00:00Z', endDate: '2026-12-11T18:00:00Z', orgId: w.orgA },
    })).body.id;
    const category = await h.call<{ id: string }>('POST', `/v1/tournaments/${t}/categories`, { token: sync.token, body: categoryBody });
    expect(category.status).toBe(201);
    expect((await h.call('POST', `/v1/tournaments/${t}/courts`, { token: sync.token, body: { name: 'C', number: 1 } })).status).toBe(201);
    expect((await h.call('GET', `/v1/tournaments/${t}`, { token: sync.token })).status).toBe(200);
    // Organizer-only: bracket generation and deletes need scope manage.
    expect((await h.call('POST', `/v1/tournaments/${t}/categories/${category.body.id}/bracket`, { token: sync.token, body: {}, headers: { 'idempotency-key': uuid() } })).status).toBe(403);
    expect((await h.call('DELETE', `/v1/tournaments/${t}/categories/${category.body.id}`, { token: sync.token, headers: { 'if-match': '"1"', 'idempotency-key': uuid() } })).status).toBe(403);
    expect((await h.call('DELETE', `/v1/tournaments/${t}`, { token: sync.token, headers: { 'if-match': '"1"' } })).status).toBe(403);
  });

  it('schedules through the venue-day routes only (RamC, 2026-12-08)', async () => {
    const t = w.tournamentA;
    const day = `/v1/tournaments/${t}/venue-days/2026-12-10`;
    const slot = { courtId: 'no-such-court', startAt: '2026-12-10T09:00:00.000Z', endAt: '2026-12-10T09:30:00.000Z' };
    const denied = (status: number): boolean => status === 401 || status === 403;
    // Any key reads a venue day; only manage writes it.
    expect(denied((await h.call('GET', day, { token: w.readA.token })).status)).toBe(false);
    const sync = await issue(w.adminA, w.orgA, 'sync', 'Sync for scheduling');
    expect((await h.call('PUT', `${day}/schedule/slots/no-such-match`, { token: sync.token, body: slot, headers: { 'if-match': '"0"', 'idempotency-key': uuid() } })).status).toBe(403);
    expect(denied((await h.call('PUT', `${day}/schedule/slots/no-such-match`, { token: w.writeA.token, body: slot, headers: { 'if-match': '"0"', 'idempotency-key': uuid() } })).status)).toBe(false);
    // Another organization's tournament stays closed, for reads and writes.
    const other = `/v1/tournaments/${w.tournamentB}/venue-days/2026-12-10`;
    expect((await h.call('GET', other, { token: w.writeA.token })).status).toBe(403);
    expect((await h.call('PUT', `${other}/schedule/slots/no-such-match`, { token: w.writeA.token, body: slot, headers: { 'if-match': '"0"', 'idempotency-key': uuid() } })).status).toBe(403);
    // The deprecated schedule routes no longer take partner keys at all: like any user-only route, 401.
    expect((await h.call('PATCH', `/v1/tournaments/${t}/matches/no-such-match/schedule`, { token: w.writeA.token, body: { lockedTime: true } })).status).toBe(401);
    expect((await h.call('POST', `/v1/tournaments/${t}/schedule/publish`, { token: w.writeA.token, body: {}, headers: { 'idempotency-key': uuid() } })).status).toBe(401);
  });

  it('reads a credential stored with the pre-ARCH-02 scope write as manage', () => {
    expect([storedScope('write'), storedScope('read'), storedScope('sync'), storedScope('manage'), storedScope('admin')]).toEqual(['manage', 'read', 'sync', 'manage', null]);
  });

  it('refuses writes with scope read', async () => {
    const t = w.tournamentA;
    expect((await h.call('POST', `/v1/tournaments/${t}/categories`, { token: w.readA.token, body: categoryBody })).status).toBe(403);
    expect((await h.call('PATCH', `/v1/tournaments/${t}`, { token: w.readA.token, body: { description: 'x' } })).status).toBe(403);
    expect((await h.call('POST', `/v1/tournaments/${t}/courts`, { token: w.readA.token, body: { name: 'C', number: 7 } })).status).toBe(403);
    expect((await h.call('DELETE', `/v1/tournaments/${t}`, { token: w.readA.token, headers: { 'if-match': '"1"' } })).status).toBe(403);
    const create = await h.call('POST', '/v1/tournaments', {
      token: w.readA.token,
      body: { name: 'Read only', format: 'round_robin', startDate: '2026-12-10T09:00:00Z', endDate: '2026-12-11T18:00:00Z', orgId: w.orgA },
    });
    expect(create.status).toBe(403);
  });

  it('checks the scope before the body, so a read key gets 403 on a write route whatever it sends (T-35)', async () => {
    const t = w.tournamentA;
    const incomplete = await h.call('POST', `/v1/tournaments/${t}/courts`, { token: w.readA.token, body: {} });
    expect(incomplete.status).toBe(403);
    const unknownField = await h.call('POST', `/v1/tournaments/${t}/categories`, { token: w.readA.token, body: { bogus: true } });
    expect(unknownField.status).toBe(403);
    // A key that may write still gets the field list for a bad body.
    expect((await h.call('POST', `/v1/tournaments/${t}/courts`, { token: w.writeA.token, body: {} })).status).toBe(400);
  });

  it('refuses member, credential, volunteer, platform and org-admin operations even with scope manage', async () => {
    const t = w.tournamentA;
    const key = w.writeA.token;
    const target = await h.user(`target-${uuid().slice(0, 8)}`);
    const denied: [string, string, unknown?][] = [
      // org and tournament members
      ['GET', `/v1/orgs/${w.orgA}/members`],
      ['POST', `/v1/orgs/${w.orgA}/members`, { userId: target.id, role: 'admin' }],
      ['PATCH', `/v1/orgs/${w.orgA}/members/${w.organizerA.id}`, { role: 'admin' }],
      ['DELETE', `/v1/orgs/${w.orgA}/members/${w.organizerA.id}`],
      ['GET', `/v1/tournaments/${t}/members`],
      ['POST', `/v1/tournaments/${t}/members`, { userId: target.id, role: 'organizer' }],
      ['DELETE', `/v1/tournaments/${t}/members/${w.adminA.id}`],
      // partner credentials
      ['GET', `/v1/orgs/${w.orgA}/partner-credentials`],
      ['POST', `/v1/orgs/${w.orgA}/partner-credentials`, { name: 'Self issued', scope: 'manage' }],
      ['POST', `/v1/orgs/${w.orgA}/partner-credentials/${w.readA.id}/rotate`],
      ['DELETE', `/v1/orgs/${w.orgA}/partner-credentials/${w.readA.id}`],
      // volunteer PINs and sessions
      ['GET', `/v1/tournaments/${t}/volunteer-access`],
      ['PUT', `/v1/tournaments/${t}/volunteer-access/checkin`, { enabled: true, pin: '480315' }],
      ['DELETE', `/v1/tournaments/${t}/volunteer-access/checkin/sessions`],
      // platform and admin operations
      ['GET', '/v1/admin/overview'],
      ['GET', '/v1/users'],
      ['GET', '/v1/orgs'],
      ['POST', '/v1/orgs', { name: 'Partner Org', slug: 'partner-org' }],
      ['PUT', `/v1/orgs/${w.orgA}/suspension`, { reason: 'x' }],
      // org administration
      ['PATCH', `/v1/orgs/${w.orgA}`, { about: 'x' }],
      ['PUT', `/v1/orgs/${w.orgA}/slug`, { slug: 'taken-over' }],
      // user-owned and cross-org collections
      ['GET', '/v1/players?q=a'],
      ['POST', '/v1/uploads', { purpose: 'bug_screenshot', contentType: 'image/png', contentLength: 64 }],
      ['GET', `/v1/tournaments/${t}/audit-logs`],
    ];
    for (const [method, path, body] of denied) {
      const res = await h.call(method, path, { token: key, body });
      expect([401, 403], `${method} ${path} -> ${res.status}`).toContain(res.status);
    }
    // Nothing changed: the organizer is still an organizer and no credential was issued by the key.
    expect((await h.runtime.deps.repos.memberships.getOrgMember(w.orgA, w.organizerA.id, { consistent: true }))?.role).toBe('organizer');
    const list = await h.call<{ items: { name: string }[] }>('GET', `/v1/orgs/${w.orgA}/partner-credentials`, { token: w.adminA.token });
    expect(list.body.items.map((c) => c.name)).not.toContain('Self issued');
  });

  it('lets scope manage make organizer-equivalent writes in its org and records the credential as actor', async () => {
    const t = w.tournamentA;
    const key = w.writeA.token;
    const actor = `partner-${w.writeA.id}`;

    const category = await h.call<{ id: string }>('POST', `/v1/tournaments/${t}/categories`, { token: key, body: categoryBody });
    expect(category.status).toBe(201);
    const court = await h.call<{ id: string }>('POST', `/v1/tournaments/${t}/courts`, { token: key, body: { name: 'Partner court', number: 41 } });
    expect(court.status).toBe(201);
    const players: string[] = [];
    for (const lastName of ['One', 'Two']) {
      const player = await h.call<{ id: string }>('POST', `/v1/tournaments/${t}/players`, { token: key, body: { firstName: 'Partner', lastName, email: `partner-${lastName.toLowerCase()}-${uuid().slice(0, 8)}@example.test` } });
      expect(player.status, JSON.stringify(player.body)).toBe(201);
      players.push(player.body.id);
    }
    const registrations: { id: string; registeredBy: string; approvedBy?: string }[] = [];
    for (const playerId of players) {
      const reg = await h.call<{ id: string; registeredBy: string; approvedBy?: string }>('POST', `/v1/tournaments/${t}/registrations`, {
        token: key,
        body: { categoryId: category.body.id, participantType: 'player', playerId, status: 'approved' },
      });
      expect(reg.status, JSON.stringify(reg.body)).toBe(201);
      registrations.push(reg.body);
    }
    expect(registrations[0]).toMatchObject({ registeredBy: actor, approvedBy: actor });
    // The actor id is a valid spec Id, so it is safe wherever a user id is serialized.
    expect(actor).toMatch(/^[A-Za-z0-9_-]{1,64}$/);

    const bracket = await h.call('POST', `/v1/tournaments/${t}/categories/${category.body.id}/bracket`, { token: key, body: {}, headers: { 'idempotency-key': uuid() } });
    expect(bracket.status, JSON.stringify(bracket.body)).toBe(201);
    expect((await h.call('GET', `/v1/tournaments/${t}/categories/${category.body.id}/bracket`, { token: w.readA.token })).status).toBe(200);

    // The audit log (read by the org admin) names the credential, with the partner term as role.
    const audit = await h.call<{ items: { actorId: string; actorRole: string; actorName: string; action: string }[] }>('GET', `/v1/tournaments/${t}/audit-logs?limit=100`, { token: w.adminA.token });
    expect(audit.status).toBe(200);
    const byPartner = audit.body.items.filter((e) => e.actorId === actor);
    expect(byPartner.map((e) => e.action)).toEqual(expect.arrayContaining(['registration_create']));
    expect(byPartner.every((e) => (e.actorRole === 'partner:sync' || e.actorRole === 'partner:manage') && e.actorName === 'Partner integration')).toBe(true);
    const stored = await h.runtime.deps.table.queryAll({ KeyConditionExpression: 'PK = :pk', ExpressionAttributeValues: { ':pk': keys.tournamentLogPartition(t) } });
    const partnerEntries = stored.filter((i) => i.actorId === actor);
    expect(partnerEntries.length).toBeGreaterThanOrEqual(3);
    expect(partnerEntries.every((i) => (i.actorRole === 'partner:sync' || i.actorRole === 'partner:manage'))).toBe(true);
  });

  it('creates a tournament in its org without an owner membership', async () => {
    const created = await h.call<{ id: string; orgId: string; createdBy: string }>('POST', '/v1/tournaments', {
      token: w.writeA.token,
      body: { name: 'Partner Open', format: 'round_robin', startDate: '2026-12-10T09:00:00Z', endDate: '2026-12-11T18:00:00Z', orgId: w.orgA },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({ orgId: w.orgA, createdBy: `partner-${w.writeA.id}` });
    const members = await h.call<{ items: unknown[] }>('GET', `/v1/tournaments/${created.body.id}/members`, { token: w.adminA.token });
    expect(members.status).toBe(200);
    expect(members.body.items).toEqual([]);
    // The org's people manage it through their org role; the other org's key cannot see it.
    expect((await h.call('GET', `/v1/tournaments/${created.body.id}`, { token: w.adminA.token })).status).toBe(200);
    expect((await h.call('GET', `/v1/tournaments/${created.body.id}`, { token: w.writeB.token })).status).toBe(403);
  });

  it('does not show player contact data to a partner key', async () => {
    const res = await h.call<{ items: Record<string, unknown>[] }>('GET', `/v1/tournaments/${w.tournamentA}/players`, { token: w.readA.token });
    expect(res.status).toBe(200);
    expect(res.body.items.length).toBeGreaterThan(0);
    expect(JSON.stringify(res.body)).not.toMatch(/@example\.test/);
    const asAdmin = await h.call('GET', `/v1/tournaments/${w.tournamentA}/players`, { token: w.adminA.token });
    expect(JSON.stringify(asAdmin.body)).toMatch(/@example\.test/);
  });
});

describe('the partner allow-list in the contract', () => {
  const ids = Object.keys(operations) as OperationId[];
  const withTerm = (term: string): OperationId[] => ids.filter((id) => (operations[id].authz.anyOf as readonly string[]).includes(term)).sort();

  // The explicit allow-list. Adding a partner term to another operation must change this test.
  const READ: OperationId[] = [
    'getBracket', 'getCategory', 'getCategoryStandings', 'getCourt', 'getLeaderboard', 'getLevelBracket', 'getLevelConfig', 'getMatch', 'getOrganization',
    'getRegistration', 'getSchedule', 'getTournament', 'listCategories', 'listCategoryMatches', 'listCourtMatches', 'listCourts', 'listLevelAssignments',
    'listLevels', 'listMatches', 'listOrgPlayers', 'listOrgTournaments', 'listRegistrations', 'listTbdSchedule', 'listTournamentPlayers',
    // INT-03, ARCH-08
    'listExternalRefs', 'resolveExternalRef',
    // ARCH-09, ARCH-10
    'listOrgEvents', 'listCourtBlocks',
    // Competition core, slice 2a
    'getCourtBoard',
    // Venue-day scheduling (RamC, 2026-12-08)
    'getTournamentVenueDay',
  ];
  // ARCH-02: what a facility sync needs. Everything else a partner may write is `manage` (opt-in, organizer-equivalent).
  const SYNC: OperationId[] = [
    'approveRegistration', 'clearCourtMaintenance', 'createCategory', 'createCourt', 'createRegistration', 'createTournament', 'createTournamentPlayer',
    'reinstateRegistration', 'rejectRegistration', 'setCourtMaintenance', 'updateCategory', 'updateCourt', 'updateRegistration', 'updateTournament',
    'updateTournamentPlayer', 'withdrawRegistration',
    // INT-05
    'importRegistrations', 'upsertOrgPlayers',
  ];
  const MANAGE: OperationId[] = [
    // announceMatch stays as a deprecated alias of callCourtMatch for partners (slice 2a, R7).
    'announceMatch', 'assignMatchCourt', 'checkInRegistration', 'completeGame', 'completeMatch', 'correctMatchResult', 'createTbdScheduleEntry',
    'delayMatch', 'deleteBracket', 'deleteCategory', 'deleteCourt', 'deleteEliminationStage', 'deleteLevelBracket', 'deleteRegistration', 'deleteTbdScheduleEntry',
    'deleteTournament', 'deleteTournamentPlayer', 'generateBracket', 'generateEliminationFromPool', 'generateLevelBracket', 'generateLevels',
    'markMatchReady', 'markNoShow', 'overrideLevelAssignment', 'recordWalkover', 'regeneratePools', 'releaseCourt', 'reorderQueue',
    'replaceMatchScores', 'resetMatch', 'resetQueue', 'scorePoint', 'setCategoryCheckInWindow', 'setCategorySeeds', 'startMatch', 'submitScoreEvents',
    'transitionTournamentState', 'unassignMatchCourt', 'undoCheckIn', 'undoNoShow', 'updateTbdScheduleEntry',
    'updateTournamentSettings',
    // Competition core, slice 2a
    'callCourtMatch', 'changePlayerBib', 'claimPlayerBib', 'recordPlayerAttendance', 'releasePlayerBib', 'replaceCourtCall', 'undoCourtCall',
    // Venue-day scheduling replaces the deprecated schedule routes for partners (RamC, 2026-12-08).
    'generateVenueDaySchedule', 'placeScheduleSlot', 'previewVenueDaySchedule', 'publishCategorySchedule', 'removeScheduleSlot', 'setScheduleLocks',
    'unpublishCategorySchedule',
  ];
  const WRITE: OperationId[] = [...SYNC, ...MANAGE];

  it('lists partner terms on exactly the allow-listed operations', () => {
    expect(withTerm('partner:read')).toEqual([...READ].sort());
    expect(withTerm('partner:sync')).toEqual([...SYNC].sort());
    expect(withTerm('partner:manage')).toEqual([...MANAGE].sort());
    expect(withTerm('partner:write')).toEqual([]);
  });

  it('keeps every other operation closed to partner keys, and the allowed ones scoped to an org or tournament', () => {
    const allowed = new Set<OperationId>([...READ, ...WRITE]);
    for (const id of ids) {
      const op = operations[id];
      const acceptsKey = op.security.some((schemes) => (schemes as readonly string[]).includes('partnerKey'));
      expect(acceptsKey, id).toBe(allowed.has(id));
      if (!allowed.has(id)) continue;
      const routeKey = `${op.method} ${op.path}`;
      expect(PARTNER_FORBIDDEN_ROUTES.some((route) => route.test(routeKey)), routeKey).toBe(false);
      expect(op.authz.resource === 'tournament:{tournamentId}' || op.authz.resource === 'org:{orgId}' || op.authz.resource === 'org:{body.orgId}', id).toBe(true);
      expect((op.authz.anyOf as readonly string[]).includes('partner:read'), id).toBe(op.method === 'GET');
    }
  });

  it('forbids members, credentials, volunteer access, platform routes and deleting an organization, whatever the spec says', () => {
    const forbidden = [
      'GET /orgs/{orgId}/members',
      'POST /orgs/{orgId}/members',
      'DELETE /orgs/{orgId}/members/{userId}',
      'POST /tournaments/{tournamentId}/members',
      'GET /orgs/{orgId}/partner-credentials',
      'POST /orgs/{orgId}/partner-credentials/{credentialId}/rotate',
      'PUT /tournaments/{tournamentId}/volunteer-access/{role}',
      'DELETE /tournaments/{tournamentId}/volunteer-access/{role}/sessions',
      'POST /public/volunteer-sessions',
      'POST /volunteer-sessions/current/refresh',
      'POST /tournaments/{tournamentId}/kiosk/self-check-ins',
      'GET /admin/overview',
      'GET /users',
      'PUT /users/{userId}/platform-role',
      'GET /me',
      'DELETE /orgs/{orgId}',
    ];
    for (const routeKey of forbidden) expect(PARTNER_FORBIDDEN_ROUTES.some((route) => route.test(routeKey)), routeKey).toBe(true);
    for (const routeKey of ['GET /orgs/{orgId}', 'GET /orgs/{orgId}/tournaments', 'POST /tournaments', 'DELETE /tournaments/{tournamentId}', 'GET /tournaments/{tournamentId}/players']) {
      expect(PARTNER_FORBIDDEN_ROUTES.some((route) => route.test(routeKey)), routeKey).toBe(false);
    }
  });
});

describe('plan gate, suspension (A-06) and key mode', () => {
  const tournamentsOf = (orgId: string): string => `/v1/orgs/${orgId}/tournaments`;

  it('refuses to create a key for an org without the partner API in its plan, and still lists its keys', async () => {
    const admin = await h.user('noPlanAdmin');
    const orgId = await h.org(admin);
    const created = await h.call<{ code: string }>('POST', `/v1/orgs/${orgId}/partner-credentials`, { token: admin.token, body: { name: 'Free', scope: 'read' } });
    expect(created.status).toBe(403);
    expect(created.body.code).toBe('PARTNER_API_NOT_IN_PLAN');
    expect((await h.call('GET', `/v1/orgs/${orgId}/partner-credentials`, { token: admin.token })).status).toBe(200);
  });

  it('stops every key of a downgraded org on the next request, keeps them, and lets them work again after an upgrade', async () => {
    const admin = await h.user('downgradeAdmin');
    const orgId = await h.org(admin);
    const key = await issue(admin, orgId, 'sync', 'Downgrade');
    expect((await h.call('GET', tournamentsOf(orgId), { token: key.token })).status).toBe(200);

    await h.setPartnerApi(orgId, false);
    const refused = await h.call<{ code: string }>('GET', tournamentsOf(orgId), { token: key.token });
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe('PARTNER_API_NOT_IN_PLAN');
    // Kept, not revoked; it cannot be rotated without the plan, but it can still be revoked.
    const list = await h.call<{ items: { id: string; status: string }[] }>('GET', `/v1/orgs/${orgId}/partner-credentials`, { token: admin.token });
    expect(list.body.items.find((c) => c.id === key.id)?.status).toBe('active');
    const rotated = await h.call<{ code: string }>('POST', `/v1/orgs/${orgId}/partner-credentials/${key.id}/rotate`, { token: admin.token });
    expect(rotated.status).toBe(403);
    expect(rotated.body.code).toBe('PARTNER_API_NOT_IN_PLAN');

    await h.setPartnerApi(orgId, true);
    expect((await h.call('GET', tournamentsOf(orgId), { token: key.token })).status).toBe(200);
    expect((await h.call('DELETE', `/v1/orgs/${orgId}/partner-credentials/${key.id}`, { token: admin.token })).status).toBe(204);
  });

  it('lets only a platform admin turn the partner API on or off', async () => {
    const admin = await h.user('entitleAdmin');
    const orgId = await h.org(admin);
    expect((await h.call('PUT', `/v1/orgs/${orgId}/entitlements`, { token: admin.token, body: { partnerApi: true } })).status).toBe(403);
    const set = await h.call<{ partnerApi: boolean; liveScores: boolean }>('PUT', `/v1/orgs/${orgId}/entitlements`, { token: w.platformAdmin.token, body: { partnerApi: true } });
    expect(set.status).toBe(200);
    expect(set.body).toMatchObject({ partnerApi: true, liveScores: false });
    const org = await h.call<{ entitlements: { partnerApi: boolean } }>('GET', `/v1/orgs/${orgId}`, { token: admin.token });
    expect(org.body.entitlements.partnerApi).toBe(true);
    expect((await h.call('POST', `/v1/orgs/${orgId}/partner-credentials`, { token: admin.token, body: { name: 'Paid', scope: 'read' } })).status).toBe(201);
  });

  it('turns every key of a suspended org off until the suspension is lifted', async () => {
    const admin = await h.user('suspendKeysAdmin');
    const orgId = await h.org(admin);
    const key = await issue(admin, orgId, 'read', 'Suspension');
    expect((await h.call('PUT', `/v1/orgs/${orgId}/suspension`, { token: w.platformAdmin.token, body: { reason: 'billing' } })).status).toBe(200);
    const refused = await h.call<{ code: string }>('GET', tournamentsOf(orgId), { token: key.token });
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe('ORG_SUSPENDED');
    expect((await h.call('DELETE', `/v1/orgs/${orgId}/suspension`, { token: w.platformAdmin.token })).status).toBe(200);
    expect((await h.call('GET', tournamentsOf(orgId), { token: key.token })).status).toBe(200);
  });

  it('refuses a live key in a test environment and a prefixed key without its prefix; keys issued before the prefix keep working', async () => {
    const admin = await h.user('modeAdmin');
    const orgId = await h.org(admin);
    const key = await issue(admin, orgId, 'read', 'Mode');
    const parsed = parsePartnerKey(key.token);
    if (!parsed) throw new Error('not a partner key');
    const bare = `cmk_${parsed.credentialId}.${parsed.secret}`;
    expect((await h.call('GET', tournamentsOf(orgId), { token: `cmk_live_${parsed.credentialId}.${parsed.secret}` })).status).toBe(401);
    expect(parsePartnerKey(bare)?.mode).toBeNull();
    expect((await h.call('GET', tournamentsOf(orgId), { token: bare })).status).toBe(401);
    // A secret item written before the prefix existed (no `prefixed` flag) accepts the bare form.
    await h.runtime.deps.table.update({ Key: keys.partnerSecret(parsed.credentialId), UpdateExpression: 'REMOVE prefixed' });
    expect((await h.call('GET', tournamentsOf(orgId), { token: bare })).status).toBe(200);
    expect((await h.call('GET', tournamentsOf(orgId), { token: key.token })).status).toBe(200);
  });

  it('lets a blocked key through the gateway authorizer so the API function names the refusal', async () => {
    const admin = await h.user('gatewayBlockedAdmin');
    const orgId = await h.org(admin);
    const key = await issue(admin, orgId, 'read', 'Gateway');
    await h.setPartnerApi(orgId, false);
    const decision = await decideAccess({ routeKey: 'GET /orgs/{orgId}/tournaments', authorization: `Bearer ${key.token}`, pathParameters: { orgId } }, h.runtime.deps);
    expect(decision).toEqual({ isAuthorized: true, context: { principal: 'partner', blocked: 'PARTNER_API_NOT_IN_PLAN' } });
    expect((await h.call('GET', tournamentsOf(orgId), { token: key.token })).status).toBe(403);
    // An unknown key is still denied at the gateway.
    expect((await decideAccess({ routeKey: 'GET /orgs/{orgId}/tournaments', authorization: `Bearer cmk_test_NOSUCH.${'A'.repeat(43)}` }, h.runtime.deps)).isAuthorized).toBe(false);
  });

  it('derives the key mode from the deployment: prod is live, everything else test', () => {
    expect(partnerKeyModeFor('prod')).toBe('live');
    expect(partnerKeyModeFor('staging')).toBe('test');
    expect(partnerKeyModeFor(undefined)).toBe('test');
  });
});

describe('gateway REQUEST authorizer', () => {
  const decide = (routeKey: string, token: string, pathParameters: Record<string, string> = {}) =>
    decideAccess({ routeKey, authorization: `Bearer ${token}`, pathParameters }, h.runtime.deps);

  it('allows a valid partner key on a partner route and passes its claims on', async () => {
    const decision = await decide('GET /v1/orgs/{orgId}/tournaments', w.readA.token, { orgId: w.orgA });
    expect(decision).toEqual({ isAuthorized: true, context: { principal: 'partner', credentialId: w.readA.id, orgId: w.orgA, scope: 'read' } });
    expect((await decide('POST /tournaments/{tournamentId}/categories', w.writeA.token, { tournamentId: w.tournamentA })).isAuthorized).toBe(true);
  });

  it('denies unknown keys, a read key on a write route, and partner keys on routes without the scheme', async () => {
    expect((await decide('GET /orgs/{orgId}/tournaments', `cmk_${w.readA.id}.${'A'.repeat(43)}`)).isAuthorized).toBe(false);
    expect((await decide('POST /tournaments/{tournamentId}/categories', w.readA.token, { tournamentId: w.tournamentA })).isAuthorized).toBe(false);
    expect((await decide('GET /tournaments/{tournamentId}/kiosk/check-in-candidates', w.writeA.token, { tournamentId: w.tournamentA })).isAuthorized).toBe(false);
  });
});

describe('per-credential rate limit', () => {
  it('has a default quota per credential', () => {
    expect(PARTNER_RATE_LIMIT).toEqual({ key: 'partner', limit: 600, windowSeconds: 60 });
  });

  it('answers 429 with Retry-After for the credential over its quota while another credential and users are unaffected', async () => {
    const limited = await startHarness({ partnerRateLimit: { key: 'partner', limit: 3, windowSeconds: 60 } });
    try {
      const admin = await limited.user('admin');
      const orgId = await limited.org(admin);
      const noisy = await limited.partnerKey(admin, orgId, 'read', 'noisy');
      const quiet = await limited.partnerKey(admin, orgId, 'read', 'quiet');
      const path = `/v1/orgs/${orgId}/tournaments`;
      for (let i = 0; i < 3; i += 1) expect((await limited.call('GET', path, { token: noisy.token })).status).toBe(200);
      // The quota spans operations: a different route of the same credential is limited too.
      for (const blockedPath of [path, `/v1/orgs/${orgId}`]) {
        const blocked = await limited.call<{ code: string }>('GET', blockedPath, { token: noisy.token });
        expect(blocked.status).toBe(429);
        expect(blocked.body.code).toBe('RATE_LIMITED');
        const retryAfter = Number(blocked.headers.get('retry-after'));
        expect(retryAfter).toBeGreaterThanOrEqual(1);
        expect(retryAfter).toBeLessThanOrEqual(60);
      }
      expect((await limited.call('GET', path, { token: quiet.token })).status).toBe(200);
      for (let i = 0; i < 5; i += 1) expect((await limited.call('GET', path, { token: admin.token })).status).toBe(200);
      // Rejected keys never consume the quota of a real credential.
      for (let i = 0; i < 5; i += 1) expect((await limited.call('GET', path, { token: `cmk_${quiet.id}.${'A'.repeat(43)}` })).status).toBe(401);
      expect((await limited.call('GET', path, { token: quiet.token })).status).toBe(200);
      // The next window admits the credential again.
      limited.clock.advance(61);
      expect((await limited.call('GET', path, { token: noisy.token })).status).toBe(200);
    } finally {
      await limited.close();
    }
  });
});

describe('secrets and hashes never leak', () => {
  it('keeps the plain secret out of the table and the hash on the secret item only', async () => {
    const items = await h.scanTable();
    const dump = JSON.stringify(items);
    expect(issuedTokens.length).toBeGreaterThanOrEqual(5);
    for (const token of issuedTokens) {
      expect(dump).not.toContain(token);
      expect(dump).not.toContain(secretOf(token));
    }
    const withHash = items.filter((i) => JSON.stringify(i).includes('secretHash'));
    expect(withHash.length).toBeGreaterThan(0);
    expect(withHash.every((i) => i.type === 'PartnerCredentialSecret' && String(i.PK).startsWith('PCRED#') && i.SK === 'SECRET')).toBe(true);
    // No other item (metadata, audit, idempotency, rate counters) carries a hash of an issued secret.
    const hashes = issuedTokens.map((token) => hashPartnerSecret(secretOf(token)));
    for (const item of items.filter((i) => i.type !== 'PartnerCredentialSecret')) {
      const text = JSON.stringify(item);
      for (const hash of hashes) expect(text).not.toContain(hash);
    }
  });

  it('keeps keys, secrets and hashes out of the logs', async () => {
    // Provoke the rejection log lines too.
    await h.call('GET', `/v1/orgs/${w.orgA}/tournaments`, { token: `${w.readA.token}x` });
    const dump = JSON.stringify(h.logger.entries);
    expect(dump).toContain('partner key rejected');
    for (const token of issuedTokens) {
      expect(dump).not.toContain(token);
      expect(dump).not.toContain(secretOf(token));
      expect(dump).not.toContain(hashPartnerSecret(secretOf(token)));
    }
    expect(dump).not.toContain('cmk_');
  });

  it('redacts a partner key that ends up in free text', () => {
    expect(redactText(`failed for ${w.readA.token} today`)).toBe('failed for [partner-key] today');
    expect(redactText(`Authorization: Bearer ${w.readA.token}`)).not.toContain(secretOf(w.readA.token));
  });
});
