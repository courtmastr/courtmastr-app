// @vitest-environment node
// E5 merge requests through the HTTP shim: the leased state machine (COR-13: each step conditional, one open request
// per source), the requester scoping, no self-review (SEC-07), the user-conflict override and the merge itself
// (roster repointed, stats moved, the source retired from the directory).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness, type TestUser } from './support/harness';
import { cmd, createCategory, expectStatus, register } from './support/workspace';

interface Merge {
  readonly id: string;
  readonly status: string;
  readonly requestedBy: string;
  readonly requestedByRole: string;
  readonly conflictingUserIds?: boolean;
  readonly [extra: string]: unknown;
}

let h: Harness;
let adminA: TestUser;
let adminB: TestUser;
let organizer: TestUser;
let player: TestUser;
let stranger: TestUser;
let tournamentId: string;
let counter = 0;

const withEmail = async (user: TestUser, email: string): Promise<string> =>
  (await h.call<{ accessToken: string }>('POST', '/__dev/token', { body: { sub: user.sub, email } })).body.accessToken;

/** A global player created by the organizer (linked to nobody). */
const globalPlayer = async (lastName = 'Merge'): Promise<string> => {
  counter += 1;
  const res = await h.call<{ id: string }>('POST', '/v1/players', { token: organizer.token, body: { firstName: `M${counter}`, lastName, email: `merge-${counter}@example.test` } });
  return expectStatus(res, 201).body.id;
};

/** A global player linked to `user` (find-or-create with their own verified email). */
const ownPlayer = async (user: TestUser, email: string): Promise<{ id: string; token: string }> => {
  const token = await withEmail(user, email);
  const res = await h.call<{ id: string }>('POST', '/v1/players', { token, body: { firstName: 'Own', lastName: 'Identity', email } });
  return { id: expectStatus(res, 201).body.id, token };
};

const create = (token: string, body: Record<string, unknown>) => h.call<Merge>('POST', '/v1/merge-requests', { token, body, headers: cmd() });
const decide = (token: string, id: string, verb: 'approve' | 'reject' | 'execute', body?: unknown) =>
  h.call<Merge & { type?: string }>('POST', `/v1/merge-requests/${id}/${verb}`, { token, body, headers: cmd() });

beforeAll(async () => {
  h = await startHarness();
  adminA = await h.user('m-admin-a', { groups: ['admin'] });
  adminB = await h.user('m-admin-b', { groups: ['admin'] });
  organizer = await h.user('m-organizer');
  player = await h.user('m-player');
  stranger = await h.user('m-stranger');
  const orgId = await h.org(organizer);
  tournamentId = (await h.tournament(organizer, orgId)).id;
});

afterAll(async () => {
  await h.close();
});

describe('filing and reading', () => {
  it('scopes requests to the requester and lets players ask only about their own identity', async () => {
    const [a, b] = [await globalPlayer(), await globalPlayer()];
    expectStatus(await create(stranger.token, { sourcePlayerId: a, targetPlayerId: b }), 403);
    const own = await ownPlayer(player, 'merge.player@example.test');
    const filed = await create(own.token, { sourcePlayerId: a, targetPlayerId: own.id, reason: 'same person' });
    expect(expectStatus(filed, 201).body).toMatchObject({ status: 'pending', requestedBy: player.id, requestedByRole: 'player', conflictingUserIds: false });
    expectStatus(await create(own.token, { sourcePlayerId: a, targetPlayerId: own.id, status: 'approved' }), 400);
    expectStatus(await create(organizer.token, { sourcePlayerId: a, targetPlayerId: b }), 409);
    expectStatus(await create(organizer.token, { sourcePlayerId: b, targetPlayerId: b }), 422);
    expectStatus(await h.call('GET', `/v1/merge-requests/${filed.body.id}`, { token: own.token }), 200);
    expectStatus(await h.call('GET', `/v1/merge-requests/${filed.body.id}`, { token: stranger.token }), 403);
    const mine = await h.call<{ items: Merge[] }>('GET', '/v1/merge-requests', { token: own.token });
    expect(expectStatus(mine, 200).body.items.map((m) => m.id)).toEqual([filed.body.id]);
    const theirs = await h.call<{ items: Merge[] }>('GET', '/v1/merge-requests', { token: stranger.token });
    expect(expectStatus(theirs, 200).body.items).toEqual([]);
    const pending = await h.call<{ items: Merge[] }>('GET', '/v1/merge-requests?status=pending', { token: adminA.token });
    expect(pending.body.items.map((m) => m.id)).toContain(filed.body.id);
    expect((await h.call<{ identityStatus: string }>('GET', `/v1/players/${a}`, { token: organizer.token })).body.identityStatus).toBe('pending_merge');
  });

  it('lets exactly one of two concurrent requests for a source through', async () => {
    const [source, t1, t2] = [await globalPlayer(), await globalPlayer(), await globalPlayer()];
    const results = await Promise.all([t1, t2].map((targetPlayerId) => create(organizer.token, { sourcePlayerId: source, targetPlayerId })));
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
  });
});

describe('review and execution', () => {
  it('refuses self-review, needs the override for two linked users, and rejects back to active', async () => {
    const [a, b] = [await globalPlayer(), await globalPlayer()];
    const filed = expectStatus(await create(adminA.token, { sourcePlayerId: a, targetPlayerId: b }), 201).body;
    expect(filed.requestedByRole).toBe('admin');
    expectStatus(await decide(adminA.token, filed.id, 'approve'), 403);
    expectStatus(await decide(organizer.token, filed.id, 'approve'), 403);
    expectStatus(await decide(adminB.token, filed.id, 'execute'), 409);
    const rejected = await decide(adminB.token, filed.id, 'reject', { note: 'different people' });
    expect(expectStatus(rejected, 200).body).toMatchObject({ status: 'rejected', reviewedBy: adminB.id });
    expectStatus(await decide(adminB.token, filed.id, 'approve'), 409);
    expect((await h.call<{ identityStatus: string }>('GET', `/v1/players/${a}`, { token: organizer.token })).body.identityStatus).toBe('active');

    const u1 = await ownPlayer(await h.user('m-linked-1'), 'linked.one@example.test');
    const u2 = await ownPlayer(await h.user('m-linked-2'), 'linked.two@example.test');
    const conflict = expectStatus(await create(adminA.token, { sourcePlayerId: u1.id, targetPlayerId: u2.id }), 201).body;
    expect(conflict.conflictingUserIds).toBe(true);
    expectStatus(await decide(adminB.token, conflict.id, 'approve'), 422);
    expect(expectStatus(await decide(adminB.token, conflict.id, 'approve', { conflictOverrideConfirmed: true }), 200).body).toMatchObject({ status: 'approved', conflictOverrideConfirmed: true });
  });

  it('executes once: roster repointed, stats moved, source retired, audited', async () => {
    const source = await globalPlayer('Source');
    const target = await globalPlayer('Target');
    const roster = await h.call<{ id: string; globalPlayerId: string }>('POST', `/v1/tournaments/${tournamentId}/players`, { token: organizer.token, body: { firstName: 'Dup', lastName: 'Source', globalPlayerId: source } });
    const rosterId = expectStatus(roster, 201).body.id;
    await register(h, organizer, tournamentId, await createCategory(h, organizer, tournamentId), rosterId);
    // A finished tournament's stats contribution of the source identity (written as the stats job does).
    const contribution = { PK: `GPLAYER#${source}`, SK: `TSTAT#${tournamentId}`, type: 'PlayerTournamentStats', playerId: source, sport: 'badminton', totals: { singles: { wins: 3, losses: 1, gamesPlayed: 4, tournamentsPlayed: 1 } }, createdAt: h.clock.now().toISOString() };
    await h.runtime.deps.table.put({ Item: contribution });

    const filed = expectStatus(await create(organizer.token, { sourcePlayerId: source, targetPlayerId: target }), 201).body;
    expect(filed.requestedByRole).toBe('organizer');
    expectStatus(await decide(adminA.token, filed.id, 'approve'), 200);
    const executed = await decide(adminA.token, filed.id, 'execute');
    expect(expectStatus(executed, 202).body).toMatchObject({ type: 'player_merge', status: 'succeeded' });
    expect(executed.headers.get('location')).toMatch(/^\/v1\/operations\//);
    expectStatus(await h.call('GET', executed.headers.get('location')!, { token: adminA.token }), 200);
    expectStatus(await decide(adminA.token, filed.id, 'execute'), 409);

    const done = await h.call<Merge>('GET', `/v1/merge-requests/${filed.id}`, { token: organizer.token });
    expect(done.body).toMatchObject({ status: 'completed', completedAt: expect.any(String) });
    const repointed = await h.call<{ items: { id: string; globalPlayerId: string }[] }>('GET', `/v1/tournaments/${tournamentId}/players`, { token: organizer.token });
    expect(repointed.body.items.find((p) => p.id === rosterId)?.globalPlayerId).toBe(target);
    const retired = await h.call<{ identityStatus: string; mergedIntoPlayerId: string }>('GET', `/v1/players/${source}`, { token: organizer.token });
    expect(retired.body).toMatchObject({ identityStatus: 'merged', mergedIntoPlayerId: target });
    const directory = await h.call<{ items: { id: string }[] }>('GET', '/v1/players?q=source', { token: organizer.token });
    expect(directory.body.items.map((p) => p.id)).not.toContain(source);
    const stats = await h.call<{ stats?: { overall: { wins: number } }; overall?: { wins: number } }>('GET', `/v1/players/${target}/stats`, { token: organizer.token });
    expect(JSON.stringify(expectStatus(stats, 200).body)).toContain('"wins":3');
    const items = await h.scanTable();
    expect(items.find((i) => i.PK === `GPLAYER#${source}` && String(i.SK).startsWith('TSTAT#'))).toBeUndefined();
    const actions = items.filter((i) => i.PK === 'PLATFORM#LOG' && i.entityId === filed.id).map((i) => i.action);
    expect(actions).toEqual(expect.arrayContaining(['merge_request_approve', 'merge_execute']));
  });
});
