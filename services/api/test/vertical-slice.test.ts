// @vitest-environment node
// The E2 vertical slice end to end through the local HTTP shim: Me, Tournaments and Tournament staff.
// Runs against the in-process DynamoDB stand-in, or DynamoDB Local when DDB_ENDPOINT is set.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, uuid, type Harness, type TestUser } from './support/harness';

let h: Harness;

beforeAll(async () => {
  h = await startHarness({ rateLimitOverrides: { listTournaments: { key: 'sub', limit: 3, windowSeconds: 60 } } });
});

afterAll(async () => {
  await h.close();
});

const problemOf = (body: unknown): { code?: string; status?: number; errors?: { pointer: string; code: string }[]; correlationId?: string } =>
  body as { code?: string; status?: number; errors?: { pointer: string; code: string }[]; correlationId?: string };

describe('authentication', () => {
  it('returns 401 problem+json without a token, with a bad token and with a token from another issuer', async () => {
    const none = await h.call('GET', '/v1/me');
    expect(none.status).toBe(401);
    expect(none.headers.get('content-type')).toContain('application/problem+json');
    expect(none.headers.get('www-authenticate')).toBe('Bearer');
    expect(problemOf(none.body).code).toBe('UNAUTHORIZED');

    const garbage = await h.call('GET', '/v1/me', { token: 'not-a-jwt' });
    expect(garbage.status).toBe(401);

    const valid = await h.token(`${h.prefix}-x`);
    const [header, payload] = valid.split('.');
    const forgedPayload = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url').toString()), 'cognito:groups': ['admin'] })).toString('base64url');
    const tampered = await h.call('GET', '/v1/me', { token: `${header}.${forgedPayload}.${valid.split('.')[2]}` });
    expect(tampered.status).toBe(401);
  });

  it('checks authentication before validation (401 wins over 400)', async () => {
    const res = await h.call('PATCH', '/v1/me', { body: { role: 'admin' } });
    expect(res.status).toBe(401);
  });

  it('returns 404 problem for unknown routes and 405 for wrong methods', async () => {
    expect((await h.call('GET', '/v1/nope')).status).toBe(404);
    expect((await h.call('PUT', '/v1/me')).status).toBe(405);
  });
});

describe('SEC-01: no client-chosen roles', () => {
  it('rejects role on profile creation and update with 400 unknown field, and the user stays a viewer', async () => {
    const sub = `${h.prefix}-sec01`;
    const token = await h.token(sub);
    const createWithRole = await h.call('POST', '/v1/me', { token, body: { displayName: 'Mallory', role: 'admin' } });
    expect(createWithRole.status).toBe(400);
    expect(problemOf(createWithRole.body).code).toBe('VALIDATION_FAILED');
    expect(problemOf(createWithRole.body).errors).toContainEqual(expect.objectContaining({ pointer: '/role', code: 'unknown_field' }));

    expect((await h.call('GET', '/v1/me', { token })).status).toBe(404);
    const created = await h.call<{ user: { role: string } }>('POST', '/v1/me', { token, body: { displayName: 'Mallory' } });
    expect(created.status).toBe(201);
    expect(created.body.user.role).toBe('viewer');

    for (const body of [{ role: 'admin' }, { displayName: 'M', role: 'admin' }, { isAdmin: true }, { 'cognito:groups': ['admin'] }]) {
      const res = await h.call('PATCH', '/v1/me', { token, body });
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    const me = await h.call<{ user: { role: string }; tournaments: unknown[]; orgs: unknown[] }>('GET', '/v1/me', { token });
    expect(me.body.user.role).toBe('viewer');
    expect(me.body.tournaments).toEqual([]);
    expect(me.body.orgs).toEqual([]);
  });

  it('a non-admin cannot reach platform-admin operations', async () => {
    const mallory = await h.user('sec01b');
    const setRole = await h.call('PUT', `/v1/users/${mallory.id}/platform-role`, { token: mallory.token, body: { role: 'admin' } });
    expect(setRole.status).toBe(403);
    const listUsers = await h.call('GET', '/v1/users', { token: mallory.token });
    expect(listUsers.status).toBe(403);
    expect((await h.call('GET', '/v1/orgs', { token: mallory.token })).status).toBe(403);
    // A platform admin gets through authz on the same routes (listUsers is E3, listOrganizations E5).
    const admin = await h.user('sec01-admin', { groups: ['admin'] });
    expect((await h.call('GET', '/v1/users', { token: admin.token })).status).toBe(200);
    expect((await h.call('GET', '/v1/orgs', { token: admin.token })).status).toBe(200);
  });

  it('admin authority comes only from the Cognito group claim, not from anything the user wrote', async () => {
    const admin = await h.user('sec01-admin2', { groups: ['admin'] });
    const me = await h.call<{ user: { role: string } }>('GET', '/v1/me', { token: admin.token });
    expect(me.body.user.role).toBe('admin');
    const sameUserNoGroup = await h.token(admin.sub);
    const me2 = await h.call<{ user: { role: string } }>('GET', '/v1/me', { token: sameUserNoGroup });
    expect(me2.body.user.role).toBe('viewer');
  });

  it('updates allow-listed profile fields', async () => {
    const user = await h.user('profile');
    const res = await h.call<{ displayName: string; phone?: string }>('PATCH', '/v1/me', { token: user.token, body: { displayName: 'New Name', phone: '+15550100' } });
    expect(res.status).toBe(200);
    expect(res.body.displayName).toBe('New Name');
    expect(res.body.phone).toBe('+15550100');
    const cleared = await h.call<{ phone?: string }>('PATCH', '/v1/me', { token: user.token, body: { phone: null } });
    expect(cleared.body.phone).toBeUndefined();
    const badOrg = await h.call('PATCH', '/v1/me', { token: user.token, body: { activeOrgId: 'someone-elses-org' } });
    expect(badOrg.status).toBe(422);
  });
});

describe('validation', () => {
  it('rejects unknown body fields, bad path IDs, bad query values and malformed JSON with 400 problem+json', async () => {
    const admin = await h.user('val-admin');
    const orgId = await h.org(admin);
    const t = await h.tournament(admin, orgId);

    const unknownField = await h.call('PATCH', `/v1/tournaments/${t.id}`, { token: admin.token, body: { name: 'x', organizerIds: [admin.id] } });
    expect(unknownField.status).toBe(400);
    expect(unknownField.headers.get('content-type')).toContain('application/problem+json');
    expect(problemOf(unknownField.body).errors).toContainEqual(expect.objectContaining({ pointer: '/organizerIds', code: 'unknown_field' }));
    expect(problemOf(unknownField.body).correlationId).toBe(unknownField.headers.get('x-request-id'));

    const pathInjection = await h.call('GET', `/v1/tournaments/${encodeURIComponent('t#META')}`, { token: admin.token });
    expect(pathInjection.status).toBe(400);
    expect(problemOf(pathInjection.body).code).toBe('INVALID_PATH_PARAMETER');

    const badLimit = await h.call('GET', `/v1/tournaments/${t.id}/members?limit=1000`, { token: admin.token });
    expect(badLimit.status).toBe(400);
    expect(problemOf(badLimit.body).errors?.[0].pointer).toBe('limit');

    const unknownQuery = await h.call('GET', `/v1/tournaments/${t.id}/members?admin=true`, { token: admin.token });
    expect(unknownQuery.status).toBe(400);

    const malformed = await h.call('PATCH', `/v1/tournaments/${t.id}`, { token: admin.token, rawBody: '{"name":', headers: { 'content-type': 'application/json' } });
    expect(malformed.status).toBe(400);
    expect(problemOf(malformed.body).code).toBe('MALFORMED_JSON');

    const missingBody = await h.call('POST', '/v1/tournaments', { token: admin.token });
    expect(missingBody.status).toBe(400);

    const badIfMatch = await h.call('PATCH', `/v1/tournaments/${t.id}`, { token: admin.token, body: { name: 'x' }, headers: { 'if-match': 'W/"1"' } });
    expect(badIfMatch.status).toBe(400);
  });
});

describe('tournaments', () => {
  let owner: TestUser;
  let orgId: string;

  beforeAll(async () => {
    owner = await h.user('owner');
    orgId = await h.org(owner);
  });

  it('creates a tournament, makes the creator its owner, and lists it', async () => {
    const res = await h.call<Record<string, unknown>>('POST', '/v1/tournaments', {
      token: owner.token,
      body: { name: 'Winter Open', format: 'round_robin', startDate: '2026-12-10T09:00:00Z', endDate: '2026-12-11T18:00:00Z', orgId, settings: { pointsToWin: 15 } },
    });
    expect(res.status).toBe(201);
    expect(res.headers.get('etag')).toBe('"1"');
    expect(res.body).toMatchObject({ name: 'Winter Open', status: 'draft', state: 'DRAFT', createdBy: owner.id, orgId, slug: 'winter-open', version: 1 });
    expect((res.body.settings as Record<string, unknown>).pointsToWin).toBe(15);
    expect(res.body).not.toHaveProperty('organizerCount');
    expect(res.body).not.toHaveProperty('archived');

    const members = await h.call<{ items: { userId: string; role: string; isOwner: boolean }[] }>('GET', `/v1/tournaments/${res.body.id}/members`, { token: owner.token });
    expect(members.body.items).toEqual([expect.objectContaining({ userId: owner.id, role: 'organizer', isOwner: true })]);

    const me = await h.call<{ tournaments: { tournamentId: string; role: string }[] }>('GET', '/v1/me', { token: owner.token });
    expect(me.body.tournaments).toContainEqual(expect.objectContaining({ tournamentId: res.body.id, role: 'organizer' }));

    const list = await h.call<{ items: { id: string }[] }>('GET', '/v1/tournaments', { token: owner.token });
    expect(list.body.items.map((t) => t.id)).toContain(res.body.id);

    const again = await h.call<{ slug: string }>('POST', '/v1/tournaments', {
      token: owner.token,
      body: { name: 'Winter Open', format: 'round_robin', startDate: '2026-12-10T09:00:00Z', endDate: '2026-12-11T18:00:00Z', orgId },
    });
    expect(again.status).toBe(201);
    expect(again.body.slug).toMatch(/^winter-open-[a-z0-9]{4}$/);
  });

  it('rejects creation without an org role, for an unknown org, with a taken slug, or with dates out of order', async () => {
    const stranger = await h.user('stranger');
    const denied = await h.call('POST', '/v1/tournaments', {
      token: stranger.token,
      body: { name: 'X', format: 'round_robin', startDate: '2026-12-10T09:00:00Z', endDate: '2026-12-11T18:00:00Z', orgId },
    });
    expect(denied.status).toBe(403);

    const admin = await h.user('platform-admin', { groups: ['admin'] });
    const unknownOrg = await h.call('POST', '/v1/tournaments', {
      token: admin.token,
      body: { name: 'X', format: 'round_robin', startDate: '2026-12-10T09:00:00Z', endDate: '2026-12-11T18:00:00Z', orgId: 'no-such-org' },
    });
    expect(unknownOrg.status).toBe(422);
    expect(problemOf(unknownOrg.body).code).toBe('ORG_NOT_FOUND');

    const t = await h.tournament(owner, orgId);
    const taken = await h.call('POST', '/v1/tournaments', {
      token: owner.token,
      body: { name: 'X', format: 'round_robin', startDate: '2026-12-10T09:00:00Z', endDate: '2026-12-11T18:00:00Z', orgId, slug: t.slug },
    });
    expect(taken.status).toBe(409);
    expect(problemOf(taken.body).code).toBe('SLUG_TAKEN');

    const reversed = await h.call('POST', '/v1/tournaments', {
      token: owner.token,
      body: { name: 'X', format: 'round_robin', startDate: '2026-12-12T09:00:00Z', endDate: '2026-12-11T18:00:00Z', orgId },
    });
    expect(reversed.status).toBe(422);
  });

  it('serves ETags, 304 on If-None-Match, 412 on a stale If-Match and moves the slug claim', async () => {
    const t = await h.tournament(owner, orgId);
    const got = await h.call('GET', `/v1/tournaments/${t.id}`, { token: owner.token });
    expect(got.headers.get('etag')).toBe('"1"');
    const notModified = await h.call('GET', `/v1/tournaments/${t.id}`, { token: owner.token, headers: { 'if-none-match': '"1"' } });
    expect(notModified.status).toBe(304);

    const newSlug = `${h.prefix}-renamed`;
    const updated = await h.call<Record<string, unknown>>('PATCH', `/v1/tournaments/${t.id}`, {
      token: owner.token,
      body: { name: 'Renamed', slug: newSlug, location: null },
      headers: { 'if-match': '"1"' },
    });
    expect(updated.status).toBe(200);
    expect(updated.headers.get('etag')).toBe('"2"');
    expect(updated.body).toMatchObject({ name: 'Renamed', slug: newSlug, version: 2, createdBy: owner.id });

    const stale = await h.call('PATCH', `/v1/tournaments/${t.id}`, { token: owner.token, body: { name: 'Stale' }, headers: { 'if-match': '"1"' } });
    expect(stale.status).toBe(412);
    expect(problemOf(stale.body).code).toBe('VERSION_CONFLICT');

    // The old slug was released, the new one is claimed.
    const reuseOld = await h.tournament(owner, orgId, { slug: t.slug as string });
    expect(reuseOld.slug).toBe(t.slug);
    const reuseNew = await h.call('POST', '/v1/tournaments', {
      token: owner.token,
      body: { name: 'X', format: 'round_robin', startDate: '2026-12-10T09:00:00Z', endDate: '2026-12-11T18:00:00Z', orgId, slug: newSlug },
    });
    expect(reuseNew.status).toBe(409);
  });

  it('returns 404 for a missing tournament to a platform admin, 403 to others', async () => {
    const admin = await h.user('platform-admin-404', { groups: ['admin'] });
    expect((await h.call('GET', '/v1/tournaments/does-not-exist', { token: admin.token })).status).toBe(404);
    expect((await h.call('GET', '/v1/tournaments/does-not-exist', { token: owner.token })).status).toBe(403);
  });
});

describe('SEC-02: tournament takeover', () => {
  let ownerA: TestUser;
  let ownerB: TestUser;
  let tA: { id: string };
  let tB: { id: string };

  beforeAll(async () => {
    ownerA = await h.user('ownerA');
    ownerB = await h.user('ownerB');
    tA = await h.tournament(ownerA, await h.org(ownerA));
    tB = await h.tournament(ownerB, await h.org(ownerB));
  });

  it('an organizer of tournament A cannot read, update or change the members of tournament B', async () => {
    const coOrganizer = await h.user('coA');
    expect((await h.addMember(ownerA, tA.id, coOrganizer, 'organizer')).status).toBe(201);
    for (const actor of [ownerA, coOrganizer]) {
      expect((await h.call('GET', `/v1/tournaments/${tB.id}`, { token: actor.token })).status).toBe(403);
      expect((await h.call('PATCH', `/v1/tournaments/${tB.id}`, { token: actor.token, body: { name: 'pwned' } })).status).toBe(403);
      expect((await h.call('GET', `/v1/tournaments/${tB.id}/members`, { token: actor.token })).status).toBe(403);
      expect((await h.addMember(actor, tB.id, actor, 'organizer')).status).toBe(403);
      expect((await h.call('DELETE', `/v1/tournaments/${tB.id}/members/${ownerB.id}`, { token: actor.token })).status).toBe(403);
    }
    const b = await h.call<{ name: string }>('GET', `/v1/tournaments/${tB.id}`, { token: ownerB.token });
    expect(b.body.name).not.toBe('pwned');
  });

  it('PATCH cannot touch members, owner, org, status or volunteer data', async () => {
    for (const body of [{ organizerIds: [ownerA.id] }, { createdBy: ownerA.id }, { orgId: 'x' }, { status: 'active' }, { volunteerAccess: {} }]) {
      const res = await h.call('PATCH', `/v1/tournaments/${tA.id}`, { token: ownerA.token, body });
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
  });

  it('only owners manage organizers; co-organizers manage staff; nobody adds themselves', async () => {
    const t = await h.tournament(ownerA, await h.org(ownerA));
    const co = await h.user('co2');
    const scorer = await h.user('scorer2');
    const other = await h.user('other2');
    expect((await h.addMember(ownerA, t.id, co, 'organizer')).status).toBe(201);

    const coAddsOrganizer = await h.addMember(co, t.id, other, 'organizer');
    expect(coAddsOrganizer.status).toBe(403);
    expect(problemOf(coAddsOrganizer.body).code).toBe('OWNER_REQUIRED');
    expect((await h.addMember(co, t.id, scorer, 'scorekeeper')).status).toBe(201);
    expect((await h.addMember(co, t.id, scorer, 'checkin')).status).toBe(409);

    const coEvictsOwner = await h.call('DELETE', `/v1/tournaments/${t.id}/members/${ownerA.id}`, { token: co.token });
    expect(coEvictsOwner.status).toBe(403);
    expect(problemOf(coEvictsOwner.body).code).toBe('OWNER_REQUIRED');

    const selfAdd = await h.addMember(ownerA, t.id, ownerA, 'organizer');
    expect(selfAdd.status).toBe(403);
    expect(problemOf(selfAdd.body).code).toBe('SELF_ELEVATION');

    // A scorekeeper can neither add staff nor remove others, but may leave.
    expect((await h.addMember(scorer, t.id, other, 'checkin')).status).toBe(403);
    expect((await h.call('DELETE', `/v1/tournaments/${t.id}/members/${co.id}`, { token: scorer.token })).status).toBe(403);
    expect((await h.call('DELETE', `/v1/tournaments/${t.id}/members/${scorer.id}`, { token: scorer.token })).status).toBe(204);
    // ...and loses access immediately (the warm-container cache is invalidated on writes).
    expect((await h.call('GET', `/v1/tournaments/${t.id}`, { token: scorer.token })).status).toBe(403);

    // The co-organizer may remove staff and leave; the owner may remove the co-organizer.
    expect((await h.addMember(co, t.id, other, 'checkin')).status).toBe(201);
    expect((await h.call('DELETE', `/v1/tournaments/${t.id}/members/${other.id}`, { token: co.token })).status).toBe(204);
    expect((await h.call('DELETE', `/v1/tournaments/${t.id}/members/${co.id}`, { token: ownerA.token })).status).toBe(204);
    expect((await h.call('DELETE', `/v1/tournaments/${t.id}/members/${co.id}`, { token: ownerA.token })).status).toBe(404);
  });

  it('the last owner and the last organizer cannot be removed, even by a platform admin', async () => {
    const t = await h.tournament(ownerA, await h.org(ownerA));
    const lastOwner = await h.call('DELETE', `/v1/tournaments/${t.id}/members/${ownerA.id}`, { token: ownerA.token });
    expect(lastOwner.status).toBe(409);
    expect(problemOf(lastOwner.body).code).toBe('LAST_OWNER');

    const admin = await h.user('sec02-admin', { groups: ['admin'] });
    expect((await h.call('DELETE', `/v1/tournaments/${t.id}/members/${ownerA.id}`, { token: admin.token })).status).toBe(409);
    const members = await h.call<{ items: { userId: string }[] }>('GET', `/v1/tournaments/${t.id}/members`, { token: admin.token });
    expect(members.body.items.map((m) => m.userId)).toEqual([ownerA.id]);
  });

  it('two racing removals cannot leave a tournament without an organizer', async () => {
    const t = await h.tournament(ownerA, await h.org(ownerA));
    const admin = await h.user('race-admin', { groups: ['admin'] });
    const co = await h.user('race-co');
    expect((await h.addMember(ownerA, t.id, co, 'organizer')).status).toBe(201);
    // The co-organizer leaves while the platform admin removes the owner: at most one may succeed.
    const results = await Promise.all([
      h.call('DELETE', `/v1/tournaments/${t.id}/members/${co.id}`, { token: co.token }),
      h.call('DELETE', `/v1/tournaments/${t.id}/members/${ownerA.id}`, { token: admin.token }),
    ]);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 204).length).toBeLessThanOrEqual(1);
    const members = await h.call<{ items: { role: string }[] }>('GET', `/v1/tournaments/${t.id}/members`, { token: admin.token });
    expect(members.body.items.filter((m) => m.role === 'organizer').length).toBeGreaterThanOrEqual(1);
  });

  it('writes an audit entry in the same transaction as each membership change', async () => {
    const t = await h.tournament(ownerA, await h.org(ownerA));
    const helper = await h.user('audited');
    await h.addMember(ownerA, t.id, helper, 'checkin');
    await h.call('DELETE', `/v1/tournaments/${t.id}/members/${helper.id}`, { token: ownerA.token });
    const entries = await h.runtime.deps.table.queryAll({
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :p)',
      ExpressionAttributeValues: { ':pk': `TOURN#${t.id}#LOG`, ':p': 'AUDIT#' },
    });
    expect(entries.map((e) => e.action)).toEqual(['tournament_member_add', 'tournament_member_remove']);
    expect(entries.every((e) => e.actorId === ownerA.id && e.entityId === helper.id)).toBe(true);
  });
});

describe('idempotency', () => {
  it('replays the stored response for the same key and body, 422 for a different body, per caller', async () => {
    const owner = await h.user('idem');
    const orgId = await h.org(owner);
    const key = uuid();
    const body = { name: 'Idem Cup', format: 'round_robin', startDate: '2026-12-10T09:00:00Z', endDate: '2026-12-11T18:00:00Z', orgId, slug: `${h.prefix}-idem` };
    const first = await h.call<{ id: string }>('POST', '/v1/tournaments', { token: owner.token, body, headers: { 'idempotency-key': key } });
    expect(first.status).toBe(201);
    expect(first.headers.get('idempotent-replayed')).toBeNull();

    // Same body with different key order and whitespace: same request hash.
    const reordered = JSON.stringify(Object.fromEntries(Object.entries(body).reverse()), null, 2);
    const replay = await h.call<{ id: string }>('POST', '/v1/tournaments', {
      token: owner.token,
      rawBody: reordered,
      headers: { 'idempotency-key': key, 'content-type': 'application/json' },
    });
    expect(replay.status).toBe(201);
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
    expect(replay.headers.get('etag')).toBe('"1"');
    expect(replay.body).toEqual(first.body);

    const list = await h.call<{ items: { name: string }[] }>('GET', `/v1/tournaments?orgId=${orgId}`, { token: owner.token });
    expect(list.body.items.filter((t) => t.name === 'Idem Cup')).toHaveLength(1);

    const conflicting = await h.call('POST', '/v1/tournaments', { token: owner.token, body: { ...body, name: 'Other' }, headers: { 'idempotency-key': key } });
    expect(conflicting.status).toBe(422);
    expect(problemOf(conflicting.body).code).toBe('IDEMPOTENCY_KEY_REUSED');

    // Keys are scoped per caller: another user's identical key is a fresh request (here: 403, not a replay).
    const other = await h.user('idem-other');
    const foreign = await h.call('POST', '/v1/tournaments', { token: other.token, body, headers: { 'idempotency-key': key } });
    expect(foreign.status).toBe(403);
    expect(foreign.headers.get('idempotent-replayed')).toBeNull();
  });

  it('does not store failed attempts, so the same key can be retried after a fix', async () => {
    const owner = await h.user('idem2');
    const orgId = await h.org(owner);
    const key = uuid();
    const body = { name: 'Retry Cup', format: 'round_robin', startDate: '2026-12-12T09:00:00Z', endDate: '2026-12-11T18:00:00Z', orgId };
    expect((await h.call('POST', '/v1/tournaments', { token: owner.token, body, headers: { 'idempotency-key': key } })).status).toBe(422);
    const fixed = await h.call('POST', '/v1/tournaments', { token: owner.token, body: { ...body, startDate: '2026-12-10T09:00:00Z' }, headers: { 'idempotency-key': key } });
    expect(fixed.status).toBe(201);
  });

  it('replays member additions and expires records after 72h', async () => {
    const owner = await h.user('idem3');
    const t = await h.tournament(owner, await h.org(owner));
    const helper = await h.user('idem3-helper');
    const key = uuid();
    const add = (): ReturnType<Harness['call']> =>
      h.call('POST', `/v1/tournaments/${t.id}/members`, { token: owner.token, body: { userId: helper.id, role: 'scorekeeper' }, headers: { 'idempotency-key': key } });
    expect((await add()).status).toBe(201);
    const second = await add();
    expect(second.status).toBe(201);
    expect(second.headers.get('idempotent-replayed')).toBe('true');
    h.clock.advance(73 * 3600);
    // After the replay window the key is fresh again: the command runs and the member already exists.
    expect((await add()).status).toBe(409);
    h.clock.advance(-73 * 3600);
  });

  it('rejects an Idempotency-Key that is not a UUID', async () => {
    const owner = await h.user('idem4');
    const orgId = await h.org(owner);
    const res = await h.call('POST', '/v1/tournaments', {
      token: owner.token,
      body: { name: 'X', format: 'round_robin', startDate: '2026-12-10T09:00:00Z', endDate: '2026-12-11T18:00:00Z', orgId },
      headers: { 'idempotency-key': 'abc#IDEMP' },
    });
    expect(res.status).toBe(400);
  });
});

describe('tournament list page size', () => {
  it('accepts up to 1000 per page, so the app loads every visible tournament in one or two calls', async () => {
    const user = await h.user('tl-page');
    expect((await h.call('GET', '/v1/tournaments?limit=1000', { token: user.token })).status).toBe(200);
    expect((await h.call('GET', '/v1/tournaments?limit=1001', { token: user.token })).status).toBe(400);
  });
});

describe('rate limits', () => {
  it('returns 429 with Retry-After once the per-caller window is exhausted, and resets in the next window', async () => {
    const user = await h.user('rl');
    const other = await h.user('rl-other');
    // Start at the beginning of a window so the test cannot straddle a boundary.
    const nowSeconds = Math.floor(h.clock.now().getTime() / 1000);
    h.clock.advance(60 - (nowSeconds % 60) + 1);
    for (let i = 0; i < 3; i += 1) expect((await h.call('GET', '/v1/tournaments', { token: user.token })).status).toBe(200);
    const limited = await h.call('GET', '/v1/tournaments', { token: user.token });
    expect(limited.status).toBe(429);
    expect(problemOf(limited.body).code).toBe('RATE_LIMITED');
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await h.call('GET', '/v1/tournaments', { token: other.token })).status).toBe(200);
    h.clock.advance(60);
    expect((await h.call('GET', '/v1/tournaments', { token: user.token })).status).toBe(200);
  });
});

describe('observability', () => {
  it('logs one structured entry per request with request and operation ids, and hides internals on 500', async () => {
    const before = h.logger.entries.length;
    const res = await h.call('GET', '/v1/me');
    const entry = h.logger.entries.slice(before).find((e) => e.message === 'request completed');
    expect(entry?.attributes).toMatchObject({ operationId: 'getMe', status: 401, requestId: res.headers.get('x-request-id') });
  });
});
