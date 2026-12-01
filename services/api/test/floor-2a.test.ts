// @vitest-environment node
// Competition core slice 2a, people on the floor (server side): Call to Court (call, undo, replace, start the called
// match, one on-deck match per court, completion promotes it), person claims across the competitions of an org,
// attendance per person (un-check-in refused while called), bibs per person (server-side next free, one winner when
// two desks race), the court board, and the transition (repair creates missing claims; matches without claims still
// complete).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness, type TestUser } from './support/harness';
import { cmd, createCategory, createCourt, createPlayer, expectStatus, generate, getMatch, register, workspace, type MatchView } from './support/workspace';

interface Problem {
  readonly code: string;
  readonly blockers?: { code: string; soft: boolean; personId?: string | null; personName?: string | null; courtId?: string | null; courtName?: string | null; conflictingMatchId?: string | null }[];
  readonly [extra: string]: unknown;
}
interface CourtView {
  readonly id: string;
  readonly status: string;
  readonly currentMatchId: string | null;
  readonly onDeckMatchId?: string | null;
}
interface CallResult {
  readonly match: MatchView & { calledCourtId?: string | null };
  readonly court: CourtView;
}

let h: Harness;
let owner: TestUser;
let orgId: string;
let courtNumber = 0;

beforeAll(async () => {
  h = await startHarness();
  owner = await h.user('floor-owner');
  orgId = await h.org(owner);
});

afterAll(async () => {
  await h.close();
});

const base = (t: string): string => `/v1/tournaments/${t}`;
const newTournament = async (settings: Record<string, unknown> = { minRestTimeMinutes: 0 }): Promise<string> => (await h.tournament(owner, orgId, { settings })).id;
const newCourt = async (t: string): Promise<string> => createCourt(h, owner, t, (courtNumber += 1));
const court = async (t: string, c: string): Promise<CourtView> => expectStatus(await h.call<CourtView>('GET', `${base(t)}/courts/${c}`, { token: owner.token }), 200).body;
const semis = async (t: string): Promise<{ semi1: MatchView; semi2: MatchView; final: MatchView }> => {
  const ws = await workspace(h, owner, t, 4, { seeded: true });
  const bracket = await generate(h, owner, ws);
  const [semi1, semi2] = bracket.matches.filter((m) => m.round === 1);
  return { semi1, semi2, final: bracket.matches.find((m) => m.round === 2) as MatchView };
};
const assign = async (t: string, matchId: string, courtId: string, extra: Record<string, unknown> = {}) =>
  h.call<{ match: MatchView }>('PUT', `${base(t)}/matches/${matchId}/court-assignment`, { token: owner.token, body: { courtId, ...extra }, headers: cmd((await getMatch(h, owner, t, matchId)).version) });
const call = async (t: string, courtId: string, matchId: string, method: 'POST' | 'PUT' = 'POST', extra: Record<string, unknown> = {}) =>
  h.call<CallResult>(method, `${base(t)}/courts/${courtId}/call`, { token: owner.token, body: { matchId, ...extra }, headers: cmd((await getMatch(h, owner, t, matchId)).version) });
const undo = async (t: string, courtId: string, matchId: string) =>
  h.call<CallResult>('DELETE', `${base(t)}/courts/${courtId}/call?matchId=${matchId}`, { token: owner.token, headers: cmd((await getMatch(h, owner, t, matchId)).version) });
const start = async (t: string, matchId: string, courtId?: string) =>
  h.call<MatchView>('POST', `${base(t)}/matches/${matchId}/start`, { token: owner.token, body: courtId ? { courtId } : {}, headers: cmd((await getMatch(h, owner, t, matchId)).version) });
const complete = async (t: string, matchId: string) =>
  h.call('POST', `${base(t)}/matches/${matchId}/complete`, {
    token: owner.token,
    body: { scores: [1, 2].map((gameNumber) => ({ gameNumber, score1: 21, score2: 0 })) },
    headers: cmd((await getMatch(h, owner, t, matchId)).version),
  });
const playerOf = async (t: string, registrationId: string): Promise<string> =>
  expectStatus(await h.call<{ playerId: string }>('GET', `${base(t)}/registrations/${registrationId}`, { token: owner.token }), 200).body.playerId;
const claims = async (): Promise<Record<string, unknown>[]> => (await h.scanTable()).filter((i) => String(i.SK).startsWith('CLAIM#'));
const claimsOf = async (matchId: string): Promise<Record<string, unknown>[]> => (await claims()).filter((i) => i.matchId === matchId);

describe('Call to Court', () => {
  it('calls a waiting match on deck, refuses a second call to the court, undoes and replaces it', async () => {
    const t = await newTournament();
    const { semi1, semi2 } = await semis(t);
    const c = await newCourt(t);
    const called = expectStatus(await call(t, c, semi1.id), 200).body;
    expect(called.match).toMatchObject({ calledCourtId: c, courtId: null });
    expect(called.court.onDeckMatchId).toBe(semi1.id);
    expect((await claimsOf(semi1.id)).length).toBe(2);
    // One on-deck match per court.
    const second = await call(t, c, semi2.id);
    expect(second.status).toBe(409);
    expect((second.body as unknown as Problem).code).toBe('ON_DECK_TAKEN');
    // Replace: semi2 takes the call, semi1 goes back to the queue with its people free.
    const replaced = expectStatus(await call(t, c, semi2.id, 'PUT'), 200).body;
    expect(replaced.court.onDeckMatchId).toBe(semi2.id);
    expect((await getMatch(h, owner, t, semi1.id)).calledCourtId ?? null).toBeNull();
    expect(await claimsOf(semi1.id)).toEqual([]);
    expect((await claimsOf(semi2.id)).length).toBe(2);
    // Undo the call of a match that is not called there: refused; of the called match: the court and people are free.
    expect((await undo(t, c, semi1.id)).status).toBe(409);
    const undone = expectStatus(await undo(t, c, semi2.id), 200).body;
    expect(undone.court.onDeckMatchId ?? null).toBeNull();
    expect(undone.match.calledCourtId ?? null).toBeNull();
    expect(await claimsOf(semi2.id)).toEqual([]);
  });

  it('starts the called match on its empty court, and promotes the on-deck match when the current one completes', async () => {
    const t = await newTournament();
    const { semi1, semi2 } = await semis(t);
    const c = await newCourt(t);
    expectStatus(await call(t, c, semi1.id), 200);
    const started = expectStatus(await start(t, semi1.id), 200).body;
    expect(started).toMatchObject({ status: 'in_progress', courtId: c });
    expect(await court(t, c)).toMatchObject({ currentMatchId: semi1.id, onDeckMatchId: null });
    // Called to a court that is in use: the call waits on deck; starting it there is refused.
    expectStatus(await call(t, c, semi2.id), 200);
    const busy = await start(t, semi2.id);
    expect(busy.status).toBe(409);
    expect((busy.body as unknown as Problem).code).toBe('COURT_BUSY');
    // Completion frees the court and walks the on-deck match on in the same write.
    expectStatus(await complete(t, semi1.id), 200);
    expect(await court(t, c)).toMatchObject({ status: 'in_use', currentMatchId: semi2.id, onDeckMatchId: null });
    expect(await getMatch(h, owner, t, semi2.id)).toMatchObject({ status: 'ready', courtId: c, calledCourtId: null });
    expect(await claimsOf(semi1.id)).toEqual([]);
    expect((await claimsOf(semi2.id)).length).toBe(2);
  });

  it('a person called to one court cannot be called to, or assigned to, another (blocker names the person and court)', async () => {
    const t = await newTournament();
    const ws = await workspace(h, owner, t, 3, { category: { format: 'round_robin' } });
    const [a, b] = (await generate(h, owner, ws)).matches;
    const [c1, c2] = [await newCourt(t), await newCourt(t)];
    expectStatus(await call(t, c1, a.id), 200);
    for (const attempt of [await call(t, c2, b.id), await assign(t, b.id, c2), await assign(t, b.id, c2, { force: true, overrideReason: 'Referee approved' })]) {
      expect(attempt.status).toBe(409);
      const problem = attempt.body as unknown as Problem;
      expect(problem.code).toBe('PLAYER_BUSY');
      expect(problem.blockers?.find((x) => x.code === 'PLAYER_BUSY')).toMatchObject({ soft: false, courtId: c1, conflictingMatchId: a.id });
      expect(problem.blockers?.find((x) => x.code === 'PLAYER_BUSY')?.personName).toMatch(/P\d/);
    }
  });

  it('a person is on one court in any competition of the org (claims are keyed on the global player)', async () => {
    const [t1, t2] = [await newTournament(), await newTournament()];
    const shared = expectStatus(await h.call<{ id: string }>('POST', '/v1/players', { token: owner.token, body: { firstName: 'Shared', lastName: 'Person', email: 'shared-person@example.test' } }), 201).body.id;
    const matchIn = async (t: string): Promise<string> => {
      const categoryId = await createCategory(h, owner, t);
      const me = expectStatus(await h.call<{ id: string }>('POST', `${base(t)}/players`, { token: owner.token, body: { firstName: 'Shared', lastName: 'Person', globalPlayerId: shared } }), 201).body.id;
      await register(h, owner, t, categoryId, me);
      await register(h, owner, t, categoryId, await createPlayer(h, owner, t, `Opp${t.slice(0, 4)}`));
      return (await generate(h, owner, { tournamentId: t, categoryId, registrationIds: [] })).matches[0].id;
    };
    const [m1, m2] = [await matchIn(t1), await matchIn(t2)];
    expectStatus(await assign(t1, m1, await newCourt(t1)), 200);
    const blocked = await assign(t2, m2, await newCourt(t2));
    expect(blocked.status).toBe(409);
    const problem = blocked.body as unknown as Problem;
    expect(problem.code).toBe('PLAYER_BUSY');
    expect(problem.blockers?.find((x) => x.code === 'PLAYER_BUSY')).toMatchObject({ personId: shared, conflictingMatchId: m1 });
    expect((await claims()).filter((i) => i.personId === shared).map((i) => i.PK)).toEqual([`ORG#${orgId}`]);
  });

  it('the court board lists current and on-deck matches and names what blocks each waiting match', async () => {
    const t = await newTournament();
    const ws = await workspace(h, owner, t, 4, { category: { format: 'round_robin' } });
    const matches = (await generate(h, owner, ws)).matches;
    const people = (m: MatchView): string[] => [m.participant1Id, m.participant2Id].filter((x): x is string => Boolean(x));
    const a = matches[0];
    const b = matches.find((m) => !people(m).some((p) => people(a).includes(p))) as MatchView;
    const c = matches.find((m) => m.id !== a.id && people(m).some((p) => people(a).includes(p))) as MatchView;
    const [c1, c2] = [await newCourt(t), await newCourt(t)];
    expectStatus(await assign(t, a.id, c1), 200);
    expectStatus(await call(t, c2, b.id), 200);
    const board = expectStatus(
      await h.call<{ courts: { court: { id: string }; currentMatch: { id: string } | null; onDeckMatch: { id: string } | null; calledAt: string | null }[]; waiting: { match: { id: string }; blockers: Problem['blockers'] }[] }>(
        'GET',
        `${base(t)}/court-board`,
        { token: owner.token },
      ),
      200,
    ).body;
    expect(board.courts.find((x) => x.court.id === c1)).toMatchObject({ currentMatch: { id: a.id }, onDeckMatch: null });
    expect(board.courts.find((x) => x.court.id === c2)?.onDeckMatch?.id).toBe(b.id);
    expect(typeof board.courts.find((x) => x.court.id === c2)?.calledAt).toBe('string');
    const waiting = board.waiting.find((w) => w.match.id === c.id);
    expect(waiting?.blockers?.some((x) => x.code === 'PLAYER_BUSY' && Boolean(x.personName) && Boolean(x.courtName))).toBe(true);
  });
});

describe('attendance per person', () => {
  it('refuses to un-check-in a person who is called until the call is undone', async () => {
    const t = await newTournament({ minRestTimeMinutes: 0, requireCheckIn: true });
    const { semi1 } = await semis(t);
    const player = await playerOf(t, semi1.participant1Id as string);
    const path = `${base(t)}/players/${player}/attendance`;
    const present = expectStatus(await h.call<{ disposition: string; version: number; changed: boolean }>('PUT', path, { token: owner.token, body: { disposition: 'present' }, headers: cmd() }), 200).body;
    expect(present).toMatchObject({ disposition: 'present', version: 1, changed: true });
    expect(expectStatus(await h.call<{ changed: boolean }>('PUT', path, { token: owner.token, body: { disposition: 'present' }, headers: cmd() }), 200).body.changed).toBe(false);
    const c = await newCourt(t);
    // Check-in is required and the opponent is not present: a soft blocker an organizer overrides with a reason.
    expectStatus(await call(t, c, semi1.id, 'POST', { override: { reason: 'Opponent on the way' } }), 200);
    const refused = await h.call<Problem>('PUT', path, { token: owner.token, body: { disposition: 'absent' }, headers: cmd() });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('PERSON_ON_COURT');
    // The registration route follows the same rule.
    expect((await h.call<Problem>('DELETE', `${base(t)}/registrations/${semi1.participant1Id}/check-in`, { token: owner.token, headers: cmd() })).body.code).toBe('PERSON_ON_COURT');
    expectStatus(await undo(t, c, semi1.id), 200);
    expect(expectStatus(await h.call<{ disposition: string; version: number }>('PUT', path, { token: owner.token, body: { disposition: 'absent' }, headers: cmd() }), 200).body).toMatchObject({ disposition: 'absent', version: 2 });
  });
});

describe('bibs per person', () => {
  it('issues the next free number on the server, refuses a taken one, changes and releases', async () => {
    const t = await newTournament();
    const [p1, p2, p3] = [await createPlayer(h, owner, t, 'Bib1'), await createPlayer(h, owner, t, 'Bib2'), await createPlayer(h, owner, t, 'Bib3')];
    const bib = (p: string, method: 'POST' | 'PUT' | 'DELETE', body?: unknown) => h.call<{ bib: number | null; created?: boolean } & Partial<Problem>>(method, `${base(t)}/players/${p}/bib`, { token: owner.token, body, headers: cmd() });
    expect(expectStatus(await bib(p1, 'POST', {}), 200).body).toMatchObject({ bib: 1, created: true });
    expect(expectStatus(await bib(p1, 'POST', {}), 200).body).toMatchObject({ bib: 1, created: false });
    expect(expectStatus(await bib(p2, 'POST', {}), 200).body.bib).toBe(2);
    const taken = await bib(p3, 'POST', { bib: 1 });
    expect(taken.status).toBe(409);
    expect(taken.body).toMatchObject({ code: 'BIB_TAKEN', nextFree: 3 });
    expect(expectStatus(await bib(p1, 'PUT', { bib: 10 }), 200).body.bib).toBe(10);
    expect(expectStatus(await bib(p3, 'POST', {}), 200).body.bib).toBe(1);
    expectStatus(await bib(p2, 'DELETE'), 200);
    expect(expectStatus(await bib(p2, 'POST', { from: 100 }), 200).body.bib).toBe(100);
  });

  it('gives exactly one winner when two desks claim the same number, and distinct numbers to concurrent next-free claims', async () => {
    const t = await newTournament();
    const players = await Promise.all([1, 2, 3, 4, 5, 6].map((i) => createPlayer(h, owner, t, `Race${i}`)));
    const same = await Promise.all(players.slice(0, 2).map((p) => h.call('POST', `${base(t)}/players/${p}/bib`, { token: owner.token, body: { bib: 42 }, headers: cmd() })));
    expect(same.map((r) => r.status).sort()).toEqual([200, 409]);
    const next = await Promise.all(players.slice(2).map((p) => h.call<{ bib: number }>('POST', `${base(t)}/players/${p}/bib`, { token: owner.token, body: {}, headers: cmd() })));
    expect(next.every((r) => r.status === 200)).toBe(true);
    expect(new Set(next.map((r) => r.body.bib)).size).toBe(next.length);
  });
});

describe('transition', () => {
  const dropClaims = async (matchId: string): Promise<void> => {
    for (const item of await claimsOf(matchId)) await h.runtime.deps.table.delete({ Key: { PK: item.PK, SK: item.SK } });
  };
  const dropPersonIds = async (matchId: string): Promise<void> => {
    const item = (await h.scanTable()).find((i) => i.type === 'MatchState' && i.apiMatchId === matchId);
    if (!item) throw new Error('match state not found');
    await h.runtime.deps.table.update({ Key: { PK: item.PK, SK: item.SK }, UpdateExpression: 'REMOVE personIds' });
  };
  const consistency = async (t: string, repair: boolean) =>
    expectStatus(await h.call<{ issues: { matchId: string; code: string; fixed: boolean }[] }>('POST', `${base(t)}/matches/consistency-check?repair=${repair}`, { token: owner.token, headers: cmd() }), 200).body.issues;

  it('the repair creates missing person claims, idempotently, and reports a conflict instead of taking a claim', async () => {
    const t = await newTournament();
    const ws = await workspace(h, owner, t, 3, { category: { format: 'round_robin' } });
    const [a, b] = (await generate(h, owner, ws)).matches;
    const [c1, c2] = [await newCourt(t), await newCourt(t)];
    expectStatus(await assign(t, a.id, c1), 200);
    await dropClaims(a.id);
    await dropPersonIds(a.id);
    // A legacy double booking: b shares a person with a and was put on c2 before claims existed.
    const bItem = (await h.scanTable()).find((i) => i.type === 'MatchState' && i.apiMatchId === b.id) as Record<string, unknown>;
    await h.runtime.deps.table.update({ Key: { PK: bItem.PK, SK: bItem.SK }, UpdateExpression: 'SET courtId = :c, #s = :s', ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':c': c2, ':s': 'ready' } });
    const c2Item = (await h.scanTable()).find((i) => i.type === 'Court' && i.id === c2) as Record<string, unknown>;
    await h.runtime.deps.table.update({ Key: { PK: c2Item.PK, SK: c2Item.SK }, UpdateExpression: 'SET currentMatch = :m, #s = :s', ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':m': { scope: bItem.scope, matchId: b.id, bracketMatchId: bItem.bracketMatchId }, ':s': 'in_use' } });

    const report = await consistency(t, false);
    expect(report.filter((i) => i.code === 'MISSING_PERSON_CLAIM').every((i) => !i.fixed)).toBe(true);
    expect(await claimsOf(a.id)).toEqual([]);
    const repaired = await consistency(t, true);
    const fixed = repaired.filter((i) => i.code === 'MISSING_PERSON_CLAIM' && i.fixed).map((i) => i.matchId);
    const conflicts = repaired.filter((i) => i.code === 'PERSON_CLAIM_CONFLICT');
    expect(fixed.length).toBeGreaterThan(0);
    expect(conflicts.length).toBe(1);
    expect(conflicts[0].fixed).toBe(false);
    const claimed = [...(await claimsOf(a.id)), ...(await claimsOf(b.id))];
    expect(new Set(claimed.map((i) => i.personId)).size).toBe(claimed.length);
    // Idempotent: a second repair finds nothing new to fix.
    expect((await consistency(t, true)).filter((i) => i.code === 'MISSING_PERSON_CLAIM')).toEqual([]);
  });

  it('the repair claims the people of a match already in progress, so they cannot be put on a second court', async () => {
    const t = await newTournament();
    const ws = await workspace(h, owner, t, 3, { category: { format: 'round_robin' } });
    const [a, b] = (await generate(h, owner, ws)).matches;
    const [c1, c2] = [await newCourt(t), await newCourt(t)];
    expectStatus(await assign(t, a.id, c1), 200);
    expectStatus(await start(t, a.id), 200);
    await dropClaims(a.id);
    await dropPersonIds(a.id);

    const repaired = await consistency(t, true);
    expect(repaired.find((i) => i.code === 'MISSING_PERSON_CLAIM' && i.matchId === a.id)?.fixed).toBe(true);
    expect((await claimsOf(a.id)).length).toBeGreaterThan(0);
    const refused = await assign(t, b.id, c2);
    expect(refused.status).toBe(409);
    expect((refused.body as unknown as Problem).code).toBe('PLAYER_BUSY');
  });

  it('refuses a player of a live match the repair claimed only in part (staging shape: the other match held the shared claim)', async () => {
    const t = await newTournament({ minRestTimeMinutes: 0, autoAssignEnabled: true });
    const ws = await workspace(h, owner, t, 3, { category: { format: 'round_robin' } });
    const [a, b] = (await generate(h, owner, ws)).matches;
    const [c1, c2] = [await newCourt(t), await newCourt(t)];
    expectStatus(await assign(t, a.id, c1), 200);
    expectStatus(await start(t, a.id), 200);
    await dropClaims(a.id);
    await dropPersonIds(a.id);
    // Before claims existed b was put on c2 and holds its people's claims, a shared player included: hide a while b is
    // assigned, then put it back in progress on c1.
    const aItem = (await h.scanTable()).find((i) => i.type === 'MatchState' && i.apiMatchId === a.id) as Record<string, unknown>;
    await h.runtime.deps.table.update({ Key: { PK: aItem.PK, SK: aItem.SK }, UpdateExpression: 'SET #s = :s REMOVE courtId', ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':s': 'scheduled' } });
    expectStatus(await assign(t, b.id, c2), 200);
    await h.runtime.deps.table.update({ Key: { PK: aItem.PK, SK: aItem.SK }, UpdateExpression: 'SET #s = :s, courtId = :c', ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':s': 'in_progress', ':c': c1 } });

    // The repair claims a's other player and reports the shared one (what staging showed for the Court 7 match).
    const repaired = await consistency(t, true);
    expect(repaired.filter((i) => i.code === 'PERSON_CLAIM_CONFLICT' && i.matchId === a.id)).toHaveLength(1);
    expect(await claimsOf(a.id)).toHaveLength(1);

    // Releasing c2 frees the shared player's claim: auto-assign must not put b back, and neither may a manual assign.
    expectStatus(await h.call('POST', `${base(t)}/courts/${c2}/release`, { token: owner.token, headers: cmd() }), 200);
    expect((await court(t, c2)).currentMatchId ?? null).toBeNull();
    expect((await getMatch(h, owner, t, b.id)).courtId ?? null).toBeNull();
    const manual = await assign(t, b.id, c2);
    expect(manual.status).toBe(409);
    expect((manual.body as unknown as Problem).blockers?.find((x) => x.code === 'PLAYER_BUSY')).toMatchObject({ conflictingMatchId: a.id });
  });

  it('refuses to place a player of a legacy in-progress match without claims, by hand or by auto-assign after a release', async () => {
    const t = await newTournament({ minRestTimeMinutes: 0, autoAssignEnabled: true });
    const ws = await workspace(h, owner, t, 3, { category: { format: 'round_robin' } });
    const [a, b] = (await generate(h, owner, ws)).matches;
    const [c1, c2] = [await newCourt(t), await newCourt(t)];
    expectStatus(await assign(t, a.id, c1), 200);
    expectStatus(await start(t, a.id), 200);
    await dropClaims(a.id);
    await dropPersonIds(a.id);

    // No repair has run: the live match state alone refuses a manual assign.
    const manual = await assign(t, b.id, c2);
    expect(manual.status).toBe(409);
    expect((manual.body as unknown as Problem).code).toBe('PLAYER_BUSY');
    expect((manual.body as unknown as Problem).blockers?.find((x) => x.code === 'PLAYER_BUSY')).toMatchObject({ conflictingMatchId: a.id });

    // Staging repro: b was put on c2 before claims existed (it held the shared player, so the repair could not claim
    // a's people); releasing c2 must not auto-assign b, or any match of a's players, back onto it.
    const bItem = (await h.scanTable()).find((i) => i.type === 'MatchState' && i.apiMatchId === b.id) as Record<string, unknown>;
    await h.runtime.deps.table.update({ Key: { PK: bItem.PK, SK: bItem.SK }, UpdateExpression: 'SET courtId = :c, #s = :s', ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':c': c2, ':s': 'ready' } });
    const c2Item = (await h.scanTable()).find((i) => i.type === 'Court' && i.id === c2) as Record<string, unknown>;
    await h.runtime.deps.table.update({ Key: { PK: c2Item.PK, SK: c2Item.SK }, UpdateExpression: 'SET currentMatch = :m, #s = :s', ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':m': { scope: bItem.scope, matchId: b.id, bracketMatchId: bItem.bracketMatchId }, ':s': 'in_use' } });
    expectStatus(await h.call('POST', `${base(t)}/courts/${c2}/release`, { token: owner.token, headers: cmd() }), 200);
    expect((await court(t, c2)).currentMatchId ?? null).toBeNull();
    expect((await getMatch(h, owner, t, b.id)).courtId ?? null).toBeNull();
  });

  it('a match on court without claims (made before slice 2a) still completes and frees its court', async () => {
    const t = await newTournament();
    const { semi1 } = await semis(t);
    const c = await newCourt(t);
    expectStatus(await assign(t, semi1.id, c), 200);
    await dropClaims(semi1.id);
    await dropPersonIds(semi1.id);
    expectStatus(await complete(t, semi1.id), 200);
    expect(await court(t, c)).toMatchObject({ status: 'available', currentMatchId: null });
    expect((await getMatch(h, owner, t, semi1.id)).status).toBe('completed');
  });
});
