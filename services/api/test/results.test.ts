// @vitest-environment node
// Spec 04 (official results): numbered result revisions, the result revision as If-Match, the widened "started"
// rule (called and on-court matches ask for confirmation), results used by a later draw, legacy backfill and scoring
// rules pinned at first play. In-process fake, through the HTTP shim.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness, type TestUser } from './support/harness';
import { cmd, completeWith, createCourt, expectStatus, generate, getMatch, workspace, type BracketView, type MatchView } from './support/workspace';

interface Problem {
  readonly code: string;
  readonly currentRevision?: number;
  readonly current?: { number: number; reason?: string };
  readonly choices?: string[];
  readonly affected?: { matchId: string; status: string; courtName?: string }[];
  readonly affectedDraws?: { id: string; kind: string }[];
}

interface Revision {
  readonly number: number;
  readonly kind: 'official' | 'void';
  readonly replaces: number | null;
  readonly source: string;
  readonly reason?: string;
}

let h: Harness;
let owner: TestUser;
let scorekeeper: TestUser;
let tournamentId: string;
let courtNumber = 0;

beforeAll(async () => {
  h = await startHarness();
  owner = await h.user('results-owner');
  scorekeeper = await h.user('results-scorekeeper');
  const orgId = await h.org(owner);
  tournamentId = (await h.tournament(owner, orgId, { settings: { minRestTimeMinutes: 0, gamesPerMatch: 3, pointsToWin: 5, mustWinBy: 2, maxPoints: 7 } })).id;
  expectStatus(await h.addMember(owner, tournamentId, scorekeeper, 'scorekeeper'), 201);
});

afterAll(async () => {
  await h.close();
});

const matchPath = (matchId: string, suffix = ''): string => `/v1/tournaments/${tournamentId}/matches/${matchId}${suffix}`;
const flipped = { scores: [{ gameNumber: 1, score1: 1, score2: 5 }, { gameNumber: 2, score1: 2, score2: 5 }], reason: 'scores were swapped' };
const revisions = async (matchId: string): Promise<Revision[]> => expectStatus(await h.call<{ items: Revision[] }>('GET', matchPath(matchId, '/revisions'), { token: owner.token }), 200).body.items;
const correct = (matchId: string, revision: number, body: Record<string, unknown> = flipped, key?: string) =>
  h.call<{ match: MatchView; revision: Revision; resetMatchIds: string[]; redrawIds: string[] } & Problem>('POST', matchPath(matchId, '/corrections'), { token: owner.token, body, headers: cmd(revision, key) });
const newCourt = async (): Promise<string> => createCourt(h, owner, tournamentId, 100 + ++courtNumber);

const semis = async (): Promise<{ semi1: MatchView; semi2: MatchView; final: MatchView }> => {
  const ws = await workspace(h, owner, tournamentId, 4, { seeded: true });
  const bracket = await generate(h, owner, ws);
  const [semi1, semi2] = bracket.matches.filter((m) => m.round === 1);
  return { semi1, semi2, final: bracket.matches.find((m) => m.round === 2) as MatchView };
};

const playedSemis = async (): Promise<{ semi1: MatchView; semi2: MatchView; final: MatchView }> => {
  const s = await semis();
  expectStatus(await completeWith(h, owner, tournamentId, s.semi1, 'participant1', 5), 200);
  expectStatus(await completeWith(h, owner, tournamentId, s.semi2, 'participant1', 5), 200);
  return s;
};

describe('finalise writes revision 1', () => {
  it('a retried finalise with the same key writes nothing more; a new key is refused and there is still one revision', async () => {
    const { semi1 } = await semis();
    const current = await getMatch(h, owner, tournamentId, semi1.id);
    const body = { scores: [1, 2].map((gameNumber) => ({ gameNumber, score1: 5, score2: 0 })) };
    const headers = cmd(current.version);
    const first = expectStatus(await h.call<{ match: MatchView }>('POST', matchPath(semi1.id, '/complete'), { token: owner.token, body, headers }), 200);
    expect(first.body.match.resultRevision).toBe(1);
    const again = await h.call<{ match: MatchView }>('POST', matchPath(semi1.id, '/complete'), { token: owner.token, body, headers });
    expect(again.headers.get('idempotent-replayed')).toBe('true');
    const other = await h.call('POST', matchPath(semi1.id, '/complete'), { token: owner.token, body, headers: cmd(first.body.match.version) });
    expect(other.status).toBe(409);
    const items = await revisions(semi1.id);
    expect(items.map((r) => [r.number, r.kind, r.source])).toEqual([[1, 'official', 'finalise']]);
  });
});

describe('the result revision is the If-Match of a correction', () => {
  it('same key returns the same answer; a second organizer naming revision 1 gets 412 STALE_REVISION with the current one', async () => {
    const { semi1, final } = await playedSemis();
    const sameWinner = { scores: [{ gameNumber: 1, score1: 5, score2: 3 }, { gameNumber: 2, score1: 5, score2: 1 }], reason: 'game 1 typo' };
    const finalBefore = await getMatch(h, owner, tournamentId, final.id);
    const key = crypto.randomUUID();
    const first = expectStatus(await correct(semi1.id, 1, sameWinner, key), 200);
    expect(first.body.revision).toMatchObject({ number: 2, replaces: 1, kind: 'official' });
    const replay = expectStatus(await correct(semi1.id, 1, sameWinner, key), 200);
    expect(replay.body.revision.number).toBe(2);
    // Same winner: no confirmation, and the final is untouched.
    expect((await getMatch(h, owner, tournamentId, final.id)).version).toBe(finalBefore.version);

    const stale = await correct(semi1.id, 1, { ...sameWinner, reason: 'other window' });
    expect(stale.status).toBe(412);
    expect(stale.body.code).toBe('STALE_REVISION');
    expect(stale.body.currentRevision).toBe(2);
    expect(stale.body.current).toMatchObject({ number: 2, reason: 'game 1 typo' });
    expect((await revisions(semi1.id)).map((r) => r.number)).toEqual([2, 1]);

    const missing = await h.call('POST', matchPath(semi1.id, '/corrections'), { token: owner.token, body: sameWinner, headers: cmd() });
    expect(missing.status).toBe(428);
    const denied = await h.call('POST', matchPath(semi1.id, '/corrections'), { token: scorekeeper.token, body: sameWinner, headers: cmd(2) });
    expect(denied.status).toBe(403);
    expect((await h.call('GET', matchPath(semi1.id, '/revisions'), { token: scorekeeper.token })).status).toBe(403);
  });
});

describe('a correction must change the scores', () => {
  it('the same scores are refused with 422 NO_CHANGE and no revision is written', async () => {
    const { semi1 } = await playedSemis();
    const same = { scores: [1, 2].map((gameNumber) => ({ gameNumber, score1: 5, score2: 0 })), reason: 'winner override only' };
    const before = await getMatch(h, owner, tournamentId, semi1.id);
    const res = await correct(semi1.id, 1, same);
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('NO_CHANGE');
    expect((await revisions(semi1.id)).map((r) => r.number)).toEqual([1]);
    expect((await getMatch(h, owner, tournamentId, semi1.id)).version).toBe(before.version);
  });
});

describe('a called or on-court match counts as started', () => {
  it('a final that is only called asks for confirmation; after it the call is gone and the claims are released', async () => {
    const { semi1, final } = await playedSemis();
    const c = await newCourt();
    const finalNow = await getMatch(h, owner, tournamentId, final.id);
    expectStatus(await h.call('POST', `/v1/tournaments/${tournamentId}/courts/${c}/call`, { token: owner.token, body: { matchId: final.id }, headers: cmd(finalNow.version) }), 200);
    expect((await getMatch(h, owner, tournamentId, final.id)).calledCourtId).toBe(c);
    const claimsOf = async (): Promise<unknown[]> => (await h.scanTable()).filter((i) => typeof i.SK === 'string' && (i.SK as string).startsWith('CLAIM#') && i.matchId === final.id);
    expect((await claimsOf()).length).toBe(2);

    const asked = await correct(semi1.id, 1);
    expect(asked.status).toBe(409);
    expect(asked.body.code).toBe('DOWNSTREAM_STARTED');
    expect(asked.body.affected).toEqual([expect.objectContaining({ matchId: final.id, status: 'called', courtName: `Court ${100 + courtNumber}` })]);
    expect((await getMatch(h, owner, tournamentId, final.id)).calledCourtId).toBe(c);

    expectStatus(await correct(semi1.id, 1, { ...flipped, confirmedAffected: [final.id] }), 200);
    const after = await getMatch(h, owner, tournamentId, final.id);
    expect(after.calledCourtId ?? null).toBeNull();
    expect([after.participant1Id, after.participant2Id]).toContain(semi1.participant2Id);
    expect(await claimsOf()).toEqual([]);
  });

  it('a confirmation with an old list is refused with the new list', async () => {
    const { semi1, final } = await playedSemis();
    const c = await newCourt();
    const asked = await correct(semi1.id, 1);
    // Nothing downstream had started: the correction goes through without asking.
    expect(asked.status).toBe(200);
    // Revision 2 now; the final is re-paired. Put it on court, then try with an empty confirmation.
    const finalNow = await getMatch(h, owner, tournamentId, final.id);
    expectStatus(await h.call('PUT', matchPath(final.id, '/court-assignment'), { token: owner.token, body: { courtId: c }, headers: cmd(finalNow.version) }), 200);
    const back = { scores: [1, 2].map((gameNumber) => ({ gameNumber, score1: 5, score2: 0 })), reason: 'it was right the first time' };
    const refused = await correct(semi1.id, 2, { ...back, confirmedAffected: [] });
    expect(refused.status).toBe(409);
    expect(refused.body.affected?.map((a) => [a.matchId, a.status])).toEqual([[final.id, 'on_court']]);
  });
});

describe('reset of a final match', () => {
  it('confirms a started downstream match, writes a void revision, and a replay is revision 3 with no reason', async () => {
    const { semi1, final } = await playedSemis();
    expectStatus(await completeWith(h, owner, tournamentId, await getMatch(h, owner, tournamentId, final.id), 'participant1', 5), 200);
    const asked = await h.call<Problem>('POST', matchPath(semi1.id, '/reset'), { token: owner.token, body: { reason: 'wrong players' }, headers: cmd(1) });
    expect(asked.status).toBe(409);
    expect(asked.body.affected?.map((a) => [a.matchId, a.status])).toEqual([[final.id, 'completed']]);
    const reset = expectStatus(await h.call<MatchView>('POST', matchPath(semi1.id, '/reset'), { token: owner.token, body: { reason: 'wrong players', confirmedAffected: [final.id] }, headers: cmd(1) }), 200);
    expect(reset.body).toMatchObject({ status: 'scheduled', resultRevision: 2 });
    expect((await revisions(semi1.id)).map((r) => [r.number, r.kind, r.source])).toEqual([[2, 'void', 'reset'], [1, 'official', 'finalise']]);
    expect((await revisions(final.id)).map((r) => [r.number, r.kind, r.source])).toEqual([[2, 'void', 'correction'], [1, 'official', 'finalise']]);
    expectStatus(await completeWith(h, owner, tournamentId, reset.body, 'participant2', 5), 200);
    expect((await revisions(semi1.id)).map((r) => [r.number, r.kind, r.reason ?? null])).toEqual([[3, 'official', null], [2, 'void', 'wrong players'], [1, 'official', null]]);
  });
});

describe('results used by a later draw', () => {
  const poolsWithElimination = async (): Promise<{ categoryId: string; pool: MatchView; stageId: string; elimination: MatchView[] }> => {
    const ws = await workspace(h, owner, tournamentId, 4, { category: { format: 'pool_to_elimination' }, seeded: true });
    const pools = await generate(h, owner, ws, { poolGroupCount: 1 });
    for (const m of pools.matches) expectStatus(await completeWith(h, owner, tournamentId, m, String(m.participant1Id) < String(m.participant2Id) ? 'participant1' : 'participant2', 5), 200);
    const elim = expectStatus(
      await h.call<BracketView>('POST', `/v1/tournaments/${tournamentId}/categories/${ws.categoryId}/elimination`, { token: owner.token, body: { qualifierCutMode: 'global_top_n', qualifierCount: 2 }, headers: cmd() }),
      201,
    ).body;
    const stageId = (elim.stages.find((s) => s.type === 'single_elimination') as { id: string }).id;
    return { categoryId: ws.categoryId, pool: await getMatch(h, owner, tournamentId, pools.matches[0].id), stageId, elimination: elim.matches.filter((m) => m.stageId === stageId) };
  };
  const header = async (categoryId: string): Promise<Record<string, unknown> | undefined> =>
    (await h.scanTable()).find((i) => i.type === 'BracketScope' && i.categoryId === categoryId && i.levelId === null);

  it('asks to choose; "record and keep the draw" leaves the draw as it was', async () => {
    const { categoryId, pool, stageId, elimination } = await poolsWithElimination();
    expect((await header(categoryId))?.usedStages).toEqual({ [pool.stageId]: [`elim-${stageId}`] });
    const asked = await correct(pool.id, 1);
    expect(asked.status).toBe(409);
    expect(asked.body.code).toBe('RESULTS_USED');
    expect(asked.body.affectedDraws).toEqual([{ id: `elim-${stageId}`, kind: 'elimination', name: expect.any(String) }]);
    const before = await Promise.all(elimination.map((m) => getMatch(h, owner, tournamentId, m.id)));
    const kept = expectStatus(await correct(pool.id, 1, { ...flipped, choice: 'record_and_keep_draw' }), 200);
    expect(kept.body.match.winnerId).toBe(pool.participant2Id);
    const after = await Promise.all(elimination.map((m) => getMatch(h, owner, tournamentId, m.id)));
    expect(after.map((m) => [m.id, m.version, m.participant1Id, m.participant2Id])).toEqual(before.map((m) => [m.id, m.version, m.participant1Id, m.participant2Id]));
  });

  it('"reopen and redraw" deletes the draw before any of its matches is called, and is refused after', async () => {
    const used = await poolsWithElimination();
    const redrawn = expectStatus(await correct(used.pool.id, 1, { ...flipped, choice: 'reopen_and_redraw' }), 200);
    expect(redrawn.body.redrawIds).toEqual([`elim-${used.stageId}`]);
    expect(redrawn.body.revision.number).toBe(2);
    expect((await header(used.categoryId))?.usedStages).toEqual({});
    expect((await h.call('GET', matchPath(used.elimination[0].id), { token: owner.token })).status).toBe(404);

    const other = await poolsWithElimination();
    const c = await newCourt();
    const drawn = other.elimination.find((m) => m.participant1Id && m.participant2Id) as MatchView;
    const drawnNow = await getMatch(h, owner, tournamentId, drawn.id);
    expectStatus(await h.call('POST', `/v1/tournaments/${tournamentId}/courts/${c}/call`, { token: owner.token, body: { matchId: drawn.id }, headers: cmd(drawnNow.version) }), 200);
    const refused = await correct(other.pool.id, 1, { ...flipped, choice: 'reopen_and_redraw' });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('LATER_STAGE_STARTED');
    expect(refused.body.affected?.map((a) => a.matchId)).toEqual([drawn.id]);
    expect((await getMatch(h, owner, tournamentId, other.pool.id)).resultRevision).toBe(1);
  });
});

describe('legacy matches and pinned rules', () => {
  it('a match finalised before revisions existed gets revision 1 (backfill) and 2 together', async () => {
    const { semi1 } = await playedSemis();
    const table = h.runtime.deps.table;
    const items = await h.scanTable();
    const state = items.find((i) => i.type === 'MatchState' && i.apiMatchId === semi1.id) as Record<string, unknown>;
    await table.update({ Key: { PK: state.PK as string, SK: state.SK as string }, UpdateExpression: 'REMOVE resultRevision, scoringRules' });
    for (const r of items.filter((i) => i.type === 'ResultRevision' && i.matchId === semi1.id)) await table.delete({ Key: { PK: r.PK as string, SK: r.SK as string } });
    const legacy = await getMatch(h, owner, tournamentId, semi1.id);
    expect(legacy.resultRevision).toBe(1);
    expect((await revisions(semi1.id)).map((r) => [r.number, r.source])).toEqual([[1, 'backfill']]);

    const sameWinner = { scores: [{ gameNumber: 1, score1: 5, score2: 3 }, { gameNumber: 2, score1: 5, score2: 1 }], reason: 'typo' };
    expectStatus(await correct(semi1.id, 1, sameWinner), 200);
    expect((await revisions(semi1.id)).map((r) => [r.number, r.source])).toEqual([[2, 'correction'], [1, 'backfill']]);
  });

  it('a correction is judged by the rules the match was played under; a new match by the new settings', async () => {
    const orgId = await h.org(owner);
    const t = (await h.tournament(owner, orgId, { settings: { minRestTimeMinutes: 0, gamesPerMatch: 3, pointsToWin: 5, mustWinBy: 2, maxPoints: 7 } })).id;
    const ws = await workspace(h, owner, t, 4, { seeded: true });
    const bracket = await generate(h, owner, ws);
    const [semi1, semi2] = bracket.matches.filter((m) => m.round === 1);
    expectStatus(await completeWith(h, owner, t, semi1, 'participant1', 5), 200);
    const tournament = expectStatus(await h.call<{ version: number }>('GET', `/v1/tournaments/${t}`, { token: owner.token }), 200).body;
    expectStatus(await h.call('PATCH', `/v1/tournaments/${t}/settings`, { token: owner.token, body: { pointsToWin: 3, maxPoints: 5 }, headers: { 'if-match': `"${tournament.version}"` } }), 200);
    // 5-2 is a finished game only under the 5-point rules the match was played under.
    const res = await h.call<{ match: MatchView }>('POST', `/v1/tournaments/${t}/matches/${semi1.id}/corrections`, {
      token: owner.token,
      body: { scores: [1, 2].map((gameNumber) => ({ gameNumber, score1: 5, score2: 2 })), reason: 'rally count' },
      headers: cmd(1),
    });
    expectStatus(res, 200);
    expect((await completeWith(h, owner, t, semi2, 'participant1', 5)).status).toBe(422);
    expectStatus(await completeWith(h, owner, t, semi2, 'participant1', 3), 200);
  });
});

describe('consistency check (section 7)', () => {
  it('MatchState equals the current official revision; drift is reported', async () => {
    const { semi1, final } = await playedSemis();
    expectStatus(await correct(semi1.id, 1), 200);
    const check = async (): Promise<{ matchId: string; code: string }[]> =>
      expectStatus(await h.call<{ issues: { matchId: string; code: string }[] }>('POST', `/v1/tournaments/${tournamentId}/matches/consistency-check`, { token: owner.token, headers: cmd() }), 200).body.issues.filter((i) => i.code === 'RESULT_REVISION_DRIFT');
    expect(await check()).toEqual([]);
    const state = (await h.scanTable()).find((i) => i.type === 'MatchState' && i.apiMatchId === semi1.id) as Record<string, unknown>;
    await h.runtime.deps.table.update({ Key: { PK: state.PK as string, SK: state.SK as string }, UpdateExpression: 'SET winnerId = :w', ExpressionAttributeValues: { ':w': semi1.participant1Id } });
    expect((await check()).map((i) => i.matchId)).toEqual([semi1.id]);
    expect(final.id).toBeTruthy();
  });
});
