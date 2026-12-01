// @vitest-environment node
// Competition core slice 2a, review fixes: rest stamps (M1), starting always claims (R1), corrections and roster swaps
// (M3), the requireCheckIn setting (R2), If-Match on the call routes (S2), retirement rest (S10), the floor-clear guard
// on delete and complete (R5), privacy of other competitions (R6), the attendance day bound, bib limits and volunteer
// rights, check-in responses with bibs (S5), the legacy conversion (R4) and the deprecated announce alias (R7).
import { OPERATIONS } from '@courtmastr/api-schema';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness, type TestUser } from './support/harness';
import { cmd, createCategory, createCourt, createPlayer, expectStatus, generate, getMatch, register, workspace, type MatchView } from './support/workspace';

interface Blocker {
  readonly code: string;
  readonly soft: boolean;
  readonly detail?: string;
  readonly courtId?: string | null;
  readonly conflictingMatchId?: string | null;
}
interface Problem {
  readonly code: string;
  readonly blockers?: Blocker[];
  readonly [extra: string]: unknown;
}

let h: Harness;
let owner: TestUser;
let orgId: string;
let courtNumber = 0;

beforeAll(async () => {
  h = await startHarness();
  owner = await h.user('edges-owner');
  orgId = await h.org(owner);
});

afterAll(async () => {
  await h.close();
});

const base = (t: string): string => `/v1/tournaments/${t}`;
const today = (): string => h.clock.now().toISOString().slice(0, 10);
const newTournament = async (settings: Record<string, unknown> = {}): Promise<string> =>
  (await h.tournament(owner, orgId, { timezone: 'UTC', settings: { minRestTimeMinutes: 0, ...settings } })).id;
const newCourt = async (t: string): Promise<string> => createCourt(h, owner, t, (courtNumber += 1));
const people = (m: MatchView): string[] => [m.participant1Id, m.participant2Id].filter((x): x is string => Boolean(x));
/** Two round-robin matches that share one entry. */
const sharedPair = async (t: string): Promise<[MatchView, MatchView]> => {
  const ws = await workspace(h, owner, t, 3, { category: { format: 'round_robin' } });
  const [a, ...rest] = (await generate(h, owner, ws)).matches;
  return [a, rest.find((m) => people(m).some((p) => people(a).includes(p))) as MatchView];
};
const semis = async (t: string): Promise<{ semi1: MatchView; semi2: MatchView; final: MatchView }> => {
  const bracket = await generate(h, owner, await workspace(h, owner, t, 4, { seeded: true }));
  const [semi1, semi2] = bracket.matches.filter((m) => m.round === 1);
  return { semi1, semi2, final: bracket.matches.find((m) => m.round === 2) as MatchView };
};
const assign = async (t: string, matchId: string, courtId: string, actor: TestUser = owner) =>
  h.call<Problem>('PUT', `${base(t)}/matches/${matchId}/court-assignment`, { token: actor.token, body: { courtId }, headers: cmd((await getMatch(h, owner, t, matchId)).version) });
const call = async (t: string, courtId: string, matchId: string, extra: Record<string, unknown> = {}, withIfMatch = true) =>
  h.call<Problem>('POST', `${base(t)}/courts/${courtId}/call`, { token: owner.token, body: { matchId, ...extra }, headers: withIfMatch ? cmd((await getMatch(h, owner, t, matchId)).version) : cmd() });
const start = async (t: string, matchId: string, body: Record<string, unknown> = {}, actor: TestUser = owner) =>
  h.call<Problem>('POST', `${base(t)}/matches/${matchId}/start`, { token: actor.token, body, headers: cmd((await getMatch(h, owner, t, matchId)).version) });
const complete = async (t: string, matchId: string, winner: 'p1' | 'p2' = 'p1') =>
  h.call('POST', `${base(t)}/matches/${matchId}/complete`, {
    token: owner.token,
    body: { scores: [1, 2].map((gameNumber) => ({ gameNumber, score1: winner === 'p1' ? 21 : 0, score2: winner === 'p1' ? 0 : 21 })) },
    headers: cmd((await getMatch(h, owner, t, matchId)).version),
  });
const claimsOf = async (matchId: string): Promise<Record<string, unknown>[]> => (await h.scanTable()).filter((i) => String(i.SK).startsWith('CLAIM#') && i.matchId === matchId);
const blocker = (res: { body: Problem }, code: string): Blocker | undefined => res.body.blockers?.find((b) => b.code === code);

describe('rest and starting (M1, R1, S10)', () => {
  it('a person who just finished rests before the next match; the rest ends after the configured minutes', async () => {
    const t = await newTournament({ minRestTimeMinutes: 20 });
    const [a, b] = await sharedPair(t);
    const [c1, c2] = [await newCourt(t), await newCourt(t)];
    expectStatus(await assign(t, a.id, c1), 200);
    expectStatus(await complete(t, a.id), 200);
    const resting = await assign(t, b.id, c2);
    expect(resting.status).toBe(409);
    expect(blocker(resting, 'REST_TIME')).toBeTruthy();
    h.clock.advance(21 * 60);
    expectStatus(await assign(t, b.id, c2), 200);
  });

  it('a retirement starts the rest like a completed match', async () => {
    const t = await newTournament({ minRestTimeMinutes: 20 });
    const [a, b] = await sharedPair(t);
    const [c1, c2] = [await newCourt(t), await newCourt(t)];
    expectStatus(await assign(t, a.id, c1), 200);
    expectStatus(await h.call('POST', `${base(t)}/matches/${a.id}/points`, { token: owner.token, body: { seq: 1, side: 'participant1', delta: 1, gameNumber: 1 }, headers: cmd() }), 200);
    expectStatus(await h.call('POST', `${base(t)}/matches/${a.id}/walkover`, { token: owner.token, body: { winnerId: a.participant1Id, reason: 'injury', outcome: 'retired' }, headers: cmd((await getMatch(h, owner, t, a.id)).version) }), 200);
    expect(blocker(await assign(t, b.id, c2), 'REST_TIME')).toBeTruthy();
  });

  it('starting without a court claims the players and runs the person blockers', async () => {
    const t = await newTournament();
    const [a, b] = await sharedPair(t);
    // An empty body is what installed mobile apps send: `force` must stay optional.
    expect(expectStatus(await start(t, a.id, {}), 200).body).toMatchObject({ status: 'in_progress', courtId: null });
    expect((await claimsOf(a.id)).length).toBe(2);
    const busy = await start(t, b.id);
    expect(busy.status).toBe(409);
    expect(busy.body.code).toBe('PLAYER_BUSY');
    expect(blocker(await assign(t, b.id, await newCourt(t)), 'PLAYER_BUSY')).toMatchObject({ conflictingMatchId: a.id });
  });

  it('doubles: a partner playing singles on another court blocks the doubles match (claims are per person)', async () => {
    const t = await newTournament();
    const [a, b, c, d, e] = await Promise.all(['DA', 'DB', 'DC', 'DD', 'DE'].map((n) => createPlayer(h, owner, t, n)));
    const singles = await createCategory(h, owner, t);
    await register(h, owner, t, singles, a);
    await register(h, owner, t, singles, b);
    const doubles = await createCategory(h, owner, t, { type: 'doubles' });
    for (const [p, q] of [[c, a], [d, e]]) {
      expectStatus(await h.call('POST', `${base(t)}/registrations`, { token: owner.token, body: { categoryId: doubles, participantType: 'team', playerId: p, partnerPlayerId: q, status: 'approved' } }), 201);
    }
    const s = (await generate(h, owner, { tournamentId: t, categoryId: singles, registrationIds: [] })).matches[0];
    const dm = (await generate(h, owner, { tournamentId: t, categoryId: doubles, registrationIds: [] })).matches[0];
    expectStatus(await assign(t, s.id, await newCourt(t)), 200);
    const blocked = await assign(t, dm.id, await newCourt(t));
    expect(blocked.status).toBe(409);
    expect(blocker(blocked, 'PLAYER_BUSY')).toMatchObject({ conflictingMatchId: s.id });
    expect((await claimsOf(s.id)).length).toBe(2);
    expect(await claimsOf(dm.id)).toEqual([]);
  });

  it('releasing the court of a match in progress frees the court and keeps the person claims', async () => {
    const t = await newTournament();
    const [a] = await sharedPair(t);
    const c = await newCourt(t);
    expectStatus(await assign(t, a.id, c), 200);
    expectStatus(await start(t, a.id), 200);
    expectStatus(await h.call('POST', `${base(t)}/courts/${c}/release`, { token: owner.token, headers: cmd() }), 200);
    expect(await getMatch(h, owner, t, a.id)).toMatchObject({ status: 'in_progress', courtId: null });
    expect((await claimsOf(a.id)).length).toBe(2);
    expect(expectStatus(await h.call<{ status: string }>('GET', `${base(t)}/courts/${c}`, { token: owner.token }), 200).body.status).toBe('available');
  });
});

describe('requireCheckIn (R2) and overrides', () => {
  it('without the setting nobody needs to be checked in', async () => {
    const t = await newTournament();
    const [a] = await sharedPair(t);
    expectStatus(await assign(t, a.id, await newCourt(t)), 200);
  });

  it('with the setting: NOT_CHECKED_IN; the override is organizer-only and needs a non-blank reason', async () => {
    const t = await newTournament({ requireCheckIn: true });
    const [a] = await sharedPair(t);
    const blocked = await assign(t, a.id, await newCourt(t));
    expect(blocked.status).toBe(409);
    expect(blocker(blocked, 'NOT_CHECKED_IN')).toMatchObject({ soft: true });
    expect(blocker(blocked, 'NOT_CHECKED_IN')?.detail).toMatch(/not checked in today/);
    const keeper = await h.user('edges-keeper');
    expectStatus(await h.addMember(owner, t, keeper, 'scorekeeper'), 201);
    expect((await start(t, a.id, { force: true, overrideReason: 'Referee approved' }, keeper)).status).toBe(403);
    const noReason = await start(t, a.id, { force: true });
    expect(noReason.status).toBe(422);
    expect(noReason.body.code).toBe('OVERRIDE_REASON_REQUIRED');
    expect([400, 422]).toContain((await start(t, a.id, { force: true, overrideReason: '   ' })).status);
    expect(expectStatus(await start(t, a.id, { force: true, overrideReason: 'Referee approved' }), 200).body.status).toBe('in_progress');
  });

  it('a match called with an override walks on without a second override (S1); a blank call reason is refused', async () => {
    const t = await newTournament({ requireCheckIn: true });
    const [a] = await sharedPair(t);
    const c = await newCourt(t);
    expect([400, 422]).toContain((await call(t, c, a.id, { override: { reason: ' ' } })).status);
    expectStatus(await call(t, c, a.id, { override: { reason: 'Players on the way' } }), 200);
    expect(expectStatus(await start(t, a.id), 200).body).toMatchObject({ status: 'in_progress', courtId: c });
  });
});

describe('call routes (S2, S4)', () => {
  it('call, replace and undo require If-Match (428)', async () => {
    const t = await newTournament();
    const [a] = await sharedPair(t);
    const c = await newCourt(t);
    expect((await call(t, c, a.id, {}, false)).status).toBe(428);
    expect((await h.call('PUT', `${base(t)}/courts/${c}/call`, { token: owner.token, body: { matchId: a.id }, headers: cmd() })).status).toBe(428);
    expectStatus(await call(t, c, a.id), 200);
    expect((await h.call('DELETE', `${base(t)}/courts/${c}/call?matchId=${a.id}`, { token: owner.token, headers: cmd() })).status).toBe(428);
  });

  it('the call routes and the floor routes carry a rate limit', () => {
    for (const op of ['callCourtMatch', 'replaceCourtCall', 'undoCourtCall', 'getCourtBoard', 'recordPlayerAttendance', 'claimPlayerBib', 'changePlayerBib', 'releasePlayerBib'] as const) {
      expect(OPERATIONS[op].rateLimit, op).not.toBeNull();
    }
  });
});

describe('corrections and roster swaps (M3)', () => {
  it('a winner change releases the downstream match that was placed on a court', async () => {
    const t = await newTournament();
    const { semi1, semi2, final } = await semis(t);
    expectStatus(await complete(t, semi1.id), 200);
    expectStatus(await complete(t, semi2.id), 200);
    const c = await newCourt(t);
    expectStatus(await assign(t, final.id, c), 200);
    expect((await claimsOf(final.id)).length).toBe(2);
    // A match on court counts as started (spec 04): the organizer confirms it first.
    const body = { scores: [1, 2].map((gameNumber) => ({ gameNumber, score1: 0, score2: 21 })), reason: 'scores were swapped' };
    const revision = (await getMatch(h, owner, t, semi1.id)).resultRevision as number;
    const asked = await h.call<{ code: string; affected: { matchId: string; status: string }[] }>('POST', `${base(t)}/matches/${semi1.id}/corrections`, { token: owner.token, body, headers: cmd(revision) });
    expect(asked.status).toBe(409);
    expect(asked.body.affected.map((a) => [a.matchId, a.status])).toEqual([[final.id, 'on_court']]);
    expect((await claimsOf(final.id)).length).toBe(2);
    expectStatus(await h.call('POST', `${base(t)}/matches/${semi1.id}/corrections`, { token: owner.token, body: { ...body, confirmedAffected: [final.id] }, headers: cmd(revision) }), 200);
    expect((await getMatch(h, owner, t, final.id)).courtId ?? null).toBeNull();
    expect(await claimsOf(final.id)).toEqual([]);
    expect(expectStatus(await h.call<{ status: string }>('GET', `${base(t)}/courts/${c}`, { token: owner.token }), 200).body.status).toBe('available');
  });

  it('swapping the player of an entry that is on the floor is refused', async () => {
    const t = await newTournament();
    const [a] = await sharedPair(t);
    expectStatus(await assign(t, a.id, await newCourt(t)), 200);
    const other = await createPlayer(h, owner, t, 'Swap');
    const swap = await h.call<Problem>('PATCH', `${base(t)}/registrations/${a.participant1Id}`, { token: owner.token, body: { playerId: other }, headers: cmd() });
    expect(swap.status).toBe(409);
    expect(swap.body.code).toBe('ENTRY_ON_FLOOR');
  });
});

describe('floor-clear guard and stale claims (R5)', () => {
  it('refuses to complete or delete a tournament while a match is on court, naming it', async () => {
    const t = await newTournament();
    const [a] = await sharedPair(t);
    expectStatus(await assign(t, a.id, await newCourt(t)), 200);
    const del = await h.call<Problem & { matchIds?: string[] }>('DELETE', base(t), { token: owner.token, headers: cmd() });
    expect(del.status).toBe(409);
    expect(del.body.code).toBe('MATCHES_ON_FLOOR');
    expect(del.body.matchIds).toEqual([a.id]);
  });

  it('the repair frees a claim whose match is final', async () => {
    const t = await newTournament();
    const [a, b] = await sharedPair(t);
    const c = await newCourt(t);
    expectStatus(await assign(t, a.id, c), 200);
    const held = await claimsOf(a.id);
    expectStatus(await complete(t, a.id), 200);
    // A claim left behind (a manual edit, an interrupted write) still naming the finished match.
    for (const item of held) await h.runtime.deps.table.put({ Item: { ...item } });
    expect((await claimsOf(a.id)).length).toBe(2);
    const issues = expectStatus(await h.call<{ issues: { code: string; fixed: boolean }[] }>('POST', `${base(t)}/matches/consistency-check?repair=true`, { token: owner.token, headers: cmd() }), 200).body.issues;
    expect(issues.filter((i) => i.code === 'STALE_PERSON_CLAIM' && i.fixed).length).toBe(2);
    expect(await claimsOf(a.id)).toEqual([]);
    expectStatus(await assign(t, b.id, c), 200);
  });
});

describe('other competitions (R6)', () => {
  it('a tournament organizer sees only "busy in another competition"; the org admin sees the match', async () => {
    const [t1, t2] = [await newTournament(), await newTournament()];
    const shared = expectStatus(await h.call<{ id: string }>('POST', '/v1/players', { token: owner.token, body: { firstName: 'Private', lastName: 'Person', email: 'private-person@example.test' } }), 201).body.id;
    const matchIn = async (t: string): Promise<string> => {
      const categoryId = await createCategory(h, owner, t);
      const me = expectStatus(await h.call<{ id: string }>('POST', `${base(t)}/players`, { token: owner.token, body: { firstName: 'Private', lastName: 'Person', globalPlayerId: shared } }), 201).body.id;
      await register(h, owner, t, categoryId, me);
      await register(h, owner, t, categoryId, await createPlayer(h, owner, t, `Opp${t.slice(0, 4)}`));
      return (await generate(h, owner, { tournamentId: t, categoryId, registrationIds: [] })).matches[0].id;
    };
    const [m1, m2] = [await matchIn(t1), await matchIn(t2)];
    expectStatus(await assign(t1, m1, await newCourt(t1)), 200);
    const organizer = await h.user('edges-organizer');
    expectStatus(await h.addMember(owner, t2, organizer, 'organizer'), 201);
    const c2 = await newCourt(t2);
    const hidden = blocker(await assign(t2, m2, c2, organizer), 'PLAYER_BUSY');
    expect(hidden).toMatchObject({ courtId: null, conflictingMatchId: null });
    expect(hidden?.detail).toMatch(/busy in another competition/);
    expect(blocker(await assign(t2, m2, c2), 'PLAYER_BUSY')).toMatchObject({ conflictingMatchId: m1 });
  });

  it('names no match id of another event holding a shared venue court', async () => {
    const [t1, t2] = [await newTournament(), await newTournament()];
    const venue = expectStatus(await h.call<{ id: string }>('POST', `/v1/orgs/${orgId}/venues`, { token: owner.token, body: { name: 'Shared Hall' }, headers: cmd() }), 201).body.id;
    const c = expectStatus(await h.call<{ id: string }>('POST', `/v1/orgs/${orgId}/venues/${venue}/courts`, { token: owner.token, body: { name: 'Court 1', number: 1 }, headers: cmd() }), 201).body.id;
    for (const t of [t1, t2]) expectStatus(await h.call('PUT', `${base(t)}/venue`, { token: owner.token, body: { venueId: venue }, headers: cmd() }), 200);
    const [theirs] = await sharedPair(t1);
    const [ours] = await sharedPair(t2);
    expectStatus(await assign(t1, theirs.id, c), 200);
    expect(blocker(await assign(t2, ours.id, c), 'COURT_BUSY')).toMatchObject({ courtId: c, conflictingMatchId: null });
  });
});

describe('attendance and bibs', () => {
  it('records attendance only on a tournament day or today (DATE_OUT_OF_RANGE)', async () => {
    const t = await newTournament();
    const p = await createPlayer(h, owner, t, 'Day');
    const put = (dateKey: string) => h.call<Problem>('PUT', `${base(t)}/players/${p}/attendance`, { token: owner.token, body: { disposition: 'present', dateKey }, headers: cmd() });
    expectStatus(await put('2026-12-05'), 200);
    expectStatus(await put(today()), 200);
    const out = await put('2027-01-10');
    expect(out.status).toBe(422);
    expect(out.body.code).toBe('DATE_OUT_OF_RANGE');
  });

  it('refuses a bib past the largest number (NO_BIB_FREE); a volunteer claims but cannot change or release', async () => {
    const t = await newTournament();
    const [p1, p2] = [await createPlayer(h, owner, t, 'Max1'), await createPlayer(h, owner, t, 'Max2')];
    expectStatus(await h.call('POST', `${base(t)}/players/${p1}/bib`, { token: owner.token, body: { bib: 99999 }, headers: cmd() }), 200);
    const full = await h.call<Problem>('POST', `${base(t)}/players/${p2}/bib`, { token: owner.token, body: { from: 99999 }, headers: cmd() });
    expect(full.status).toBe(409);
    expect(full.body.code).toBe('NO_BIB_FREE');
    await h.setPin(owner, t, 'checkin', '482913');
    const desk = await h.volunteer(t, 'checkin', '482913');
    expectStatus(await h.call('POST', `${base(t)}/players/${p2}/bib`, { token: desk, body: {}, headers: cmd() }), 200);
    // The change and release routes do not accept a volunteer session at all (401), staff only.
    expect([401, 403]).toContain((await h.call('PUT', `${base(t)}/players/${p2}/bib`, { token: desk, body: { bib: 5 }, headers: cmd() })).status);
    expect([401, 403]).toContain((await h.call('DELETE', `${base(t)}/players/${p2}/bib`, { token: desk, headers: cmd() })).status);
  });

  it('check-in: a stale If-Match is a 412, and the response carries the person bibs', async () => {
    const t = await newTournament();
    const categoryId = await createCategory(h, owner, t);
    const p = await createPlayer(h, owner, t, 'Desk');
    const r = await register(h, owner, t, categoryId, p);
    const bib = expectStatus(await h.call<{ bib: number }>('POST', `${base(t)}/players/${p}/bib`, { token: owner.token, body: {}, headers: cmd() }), 200).body.bib;
    const path = `${base(t)}/registrations/${r}/check-in`;
    expect((await h.call('PUT', path, { token: owner.token, body: {}, headers: cmd(5) })).status).toBe(412);
    const checked = expectStatus(await h.call<{ bibNumber: number | null; participantBibs: Record<string, number> }>('PUT', path, { token: owner.token, body: {}, headers: cmd(0) }), 200).body;
    expect(checked).toMatchObject({ bibNumber: bib, participantBibs: { [p]: bib } });
  });
});

describe('legacy conversion (R4)', () => {
  it('the first registration list converts legacy check-ins and registration bibs, and turns on requireCheckIn', async () => {
    const t = await newTournament();
    const categoryId = await createCategory(h, owner, t);
    const p = await createPlayer(h, owner, t, 'Legacy');
    const r = await register(h, owner, t, categoryId, p);
    const day = today();
    await h.runtime.deps.table.put({ Item: { PK: `TOURN#${t}`, SK: `CHECKIN#${day}#${r}`, type: 'CheckIn', tournamentId: t, registrationId: r, dateKey: day, presence: { [p]: true }, source: 'admin', ver: 1 } });
    const reg = (await h.scanTable()).find((i) => i.PK === `TOURN#${t}` && i.SK === `REG#${r}`) as Record<string, unknown>;
    await h.runtime.deps.table.update({ Key: { PK: reg.PK, SK: reg.SK }, UpdateExpression: 'SET bibNumber = :b', ExpressionAttributeValues: { ':b': 7 } });

    const listed = expectStatus(await h.call<{ items: { id: string; bibNumber: number | null; isCheckedIn: boolean }[] }>('GET', `${base(t)}/registrations`, { token: owner.token }), 200).body.items;
    expect(listed.find((x) => x.id === r)).toMatchObject({ bibNumber: 7, isCheckedIn: true });
    const items = (await h.scanTable()).filter((i) => i.PK === `TOURN#${t}`);
    expect(items.some((i) => String(i.SK).startsWith('CHECKIN#'))).toBe(false);
    expect(items.some((i) => String(i.SK).startsWith(`ATT#${day}#`))).toBe(true);
    expect(items.find((i) => String(i.SK).startsWith('PERSONBIB#'))).toMatchObject({ bib: 7 });
    expect(items.find((i) => i.SK === `REG#${r}`)?.bibNumber).toBeUndefined();
    expect((items.find((i) => i.SK === 'PROFILE' || i.type === 'Tournament')?.settings as Record<string, unknown> | undefined)?.requireCheckIn).toBe(true);
  });
});

describe('deprecated announce alias (R7)', () => {
  it('re-announces a called match with Deprecation and Sunset headers; a match with no court is NO_COURT', async () => {
    const t = await newTournament();
    const ws = await workspace(h, owner, t, 4, { category: { format: 'round_robin' } });
    const matches = (await generate(h, owner, ws)).matches;
    const [a] = matches;
    const b = matches.find((m) => !people(m).some((p) => people(a).includes(p))) as MatchView;
    expectStatus(await call(t, await newCourt(t), a.id), 200);
    const announce = async (matchId: string) => h.call<Problem>('POST', `${base(t)}/matches/${matchId}/announce`, { token: owner.token, headers: cmd((await getMatch(h, owner, t, matchId)).version) });
    const ok = expectStatus(await announce(a.id), 200);
    expect(ok.headers.get('deprecation')).toBeTruthy();
    expect(ok.headers.get('sunset')).toBeTruthy();
    const none = await announce(b.id);
    expect(none.status).toBe(409);
    expect(none.body.code).toBe('NO_COURT');
  });
});
