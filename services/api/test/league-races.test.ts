// @vitest-environment node
// League races (spec 05, 5a-1), RACE_RUNS runs per scenario (default 10), each on a fresh session: attendance with
// lock, correction with close, two closes, start with close (5a-2c). Same harness as
// result-races.test.ts: the fake's transactWrite waits a moment so the concurrent request reads first.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RequestContext } from '../src/context';
import type { TransactItem } from '../src/data/table';
import { createSessionFixtures } from '../src/league/fixtures';
import { loadSession } from '../src/league/session';
import { liveStandings, loadRoster, sessionFixtures } from '../src/league/standings';
import { startHarness, type Harness, type TestUser } from './support/harness';
import { cmd, createPlayer, expectStatus, getMatch } from './support/workspace';

const RUNS = Number(process.env.RACE_RUNS ?? 10);
const RACE_TIMEOUT = 15 * 60_000;
const DAY = '2026-12-05';

interface Session {
  id: string;
  version: number;
  counter: number;
  lineup: string[];
  state: string;
}

let h: Harness;
let owner: TestUser;
let cancelled = 0;
const violations: string[] = [];
// DynamoDB returns map attributes in any key order, so rows compare by value, not by their JSON text.
const canonical = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, canonical(x)])) : v;
const sameRows = (a: unknown, b: unknown): boolean => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

beforeAll(async () => {
  const unlimited = ['correctMatchResult', 'closeLeagueSession', 'lockLeagueLineup', 'recordPlayerAttendance', 'getMatch', 'completeMatch', 'createLeagueSession', 'startMatch'] as const;
  h = await startHarness({ rateLimitOverrides: Object.fromEntries(unlimited.map((op) => [op, null])) });
  owner = await h.user('league-race-owner');
  const table = h.runtime.deps.table;
  const transactWrite = table.transactWrite.bind(table);
  table.transactWrite = async (items: readonly TransactItem[]): Promise<void> => {
    if (!process.env.DDB_ENDPOINT) await new Promise((resolve) => setTimeout(resolve, 5));
    try {
      await transactWrite(items);
    } catch (err) {
      cancelled += 1;
      throw err;
    }
  };
});

afterAll(async () => {
  console.info(`league races: ${RUNS} runs per scenario; ${cancelled} transactions cancelled by a concurrent write; ${violations.length} violations${violations.length > 0 ? `:\n${violations.join('\n')}` : ''}`);
  await h.close();
});

const ctxFor = (): RequestContext =>
  ({ deps: h.runtime.deps, now: h.clock.now(), principal: { kind: 'user', sub: owner.sub, userId: owner.id }, authz: { grantedBy: 'tournament:organizer' }, ifMatch: null, idempotency: null, logger: h.logger }) as unknown as RequestContext;

const check = (run: number, scenario: string, ok: boolean, detail: () => string): void => {
  if (!ok) violations.push(`${scenario} run ${run}: ${detail()}`);
};

/** A fresh league with four people; `present` of them already checked in, and an open session. */
const fresh = async (present: number): Promise<{ leagueId: string; session: Session; players: string[]; persons: string[] }> => {
  const orgId = await h.org(owner);
  const leagueId = (await h.tournament(owner, orgId, { kind: 'league', settings: { minRestTimeMinutes: 0, gamesPerMatch: 3, pointsToWin: 21, mustWinBy: 2, maxPoints: 30 } })).id;
  const players: string[] = [];
  for (const name of ['Ana', 'Ben', 'Cal', 'Dee']) players.push(await createPlayer(h, owner, leagueId, name));
  const roster = await loadRoster(ctxFor(), leagueId);
  const persons = players.map((p) => roster.personOfPlayer.get(p) as string);
  for (const p of players.slice(0, present)) await attend(leagueId, p);
  const session = expectStatus(
    await h.call<Session>('POST', `/v1/tournaments/${leagueId}/league-sessions`, { token: owner.token, body: { name: 'Race', day: DAY, startAt: `${DAY}T18:00:00Z`, endAt: `${DAY}T21:00:00Z` }, headers: cmd() }),
    201,
  ).body;
  return { leagueId, session, players, persons };
};

const attend = (leagueId: string, playerId: string) =>
  h.call<{ disposition: string }>('PUT', `/v1/tournaments/${leagueId}/players/${playerId}/attendance`, { token: owner.token, body: { disposition: 'present', dateKey: DAY }, headers: cmd() });
const lock = (leagueId: string, s: Session, personIds: string[]) => h.call<{ code?: string }>('POST', `/v1/tournaments/${leagueId}/league-sessions/${s.id}/lineup`, { token: owner.token, body: { personIds }, headers: cmd(s.version) });
const close = (leagueId: string, sessionId: string, expectedCounter: number) =>
  h.call<{ code?: string }>('POST', `/v1/tournaments/${leagueId}/league-sessions/${sessionId}/close`, { token: owner.token, body: { expectedCounter }, headers: cmd() });

/** A locked session with its three fixtures, the first `count` played (counter = count). */
const played = async (count = 3): Promise<{ leagueId: string; sessionId: string; matchIds: string[] }> => {
  const { leagueId, session, persons } = await fresh(4);
  expectStatus(await lock(leagueId, session, persons), 200);
  const created = await createSessionFixtures(ctxFor(), await loadSession(ctxFor(), leagueId, session.id), await loadRoster(ctxFor(), leagueId));
  const matchIds = [...created.matchIds.values()];
  for (const id of matchIds.slice(0, count)) {
    const m = await getMatch(h, owner, leagueId, id);
    expectStatus(await h.call('POST', `/v1/tournaments/${leagueId}/matches/${id}/complete`, { token: owner.token, body: { scores: [{ gameNumber: 1, score1: 21, score2: 15 }, { gameNumber: 2, score1: 21, score2: 15 }] }, headers: cmd(m.version) }), 200);
  }
  return { leagueId, sessionId: session.id, matchIds };
};

describe('league races (spec 05)', () => {
  it('attendance with lock: a lock never drops someone recorded present before it', async () => {
    for (let run = 0; run < RUNS; run += 1) {
      const { leagueId, session, players, persons } = await fresh(3);
      const [recorded, locked] = await Promise.all([attend(leagueId, players[3]), lock(leagueId, session, persons)]);
      const after = await loadSession(ctxFor(), leagueId, session.id);
      // Either Dee was present in time and the lock holds all four, or the lock was refused naming her and she is
      // present (not late) afterwards.
      const lockWon = locked.status === 200 && after.state === 'locked' && after.lineup?.length === 4 && recorded.status === 200 && recorded.body.disposition === 'present';
      const lockRefused = locked.status === 409 && locked.body.code === 'NOT_PRESENT' && after.state === 'open' && recorded.status === 200 && recorded.body.disposition === 'present';
      check(run, 'attendance vs lock', lockWon || lockRefused, () => `lock ${locked.status} ${locked.body.code ?? ''}, attendance ${recorded.status} ${recorded.body.disposition}, session ${after.state}`);
    }
    expect(violations).toEqual([]);
  }, RACE_TIMEOUT);

  it('correction with close: never a snapshot that disagrees with the results', async () => {
    for (let run = 0; run < RUNS; run += 1) {
      const { leagueId, sessionId, matchIds } = await played();
      const m = await getMatch(h, owner, leagueId, matchIds[0]);
      const [corrected, closed] = await Promise.all([
        h.call<{ code?: string }>('POST', `/v1/tournaments/${leagueId}/matches/${matchIds[0]}/corrections`, {
          token: owner.token,
          body: { scores: [{ gameNumber: 1, score1: 15, score2: 21 }, { gameNumber: 2, score1: 15, score2: 21 }], reason: 'swapped' },
          headers: cmd(m.resultRevision ?? undefined),
        }),
        close(leagueId, sessionId, 3),
      ]);
      const after = await loadSession(ctxFor(), leagueId, sessionId);
      const truth = liveStandings(after, await sessionFixtures(ctxFor(), after, await loadRoster(ctxFor(), leagueId)));
      const snapshot = after.snapshots.at(-1);
      const correctionWon = corrected.status === 200 && closed.status === 409 && after.state === 'locked' && after.counter === 4;
      const closeWon = closed.status === 200 && corrected.status === 409 && corrected.body.code === 'SESSION_CLOSED' && after.state === 'closed' && sameRows(snapshot, truth);
      check(run, 'correct vs close', correctionWon || closeWon, () => `correction ${corrected.status} ${corrected.body.code ?? ''}, close ${closed.status} ${closed.body.code ?? ''}, session ${after.state} counter ${after.counter}`);
    }
    expect(violations).toEqual([]);
  }, RACE_TIMEOUT);

  it('finalise with close: the result lands and the close is refused, or the close lands and the result is refused', async () => {
    for (let run = 0; run < RUNS; run += 1) {
      const { leagueId, sessionId, matchIds } = await played(2);
      const m = await getMatch(h, owner, leagueId, matchIds[2]);
      const [finished, closed] = await Promise.all([
        h.call<{ code?: string }>('POST', `/v1/tournaments/${leagueId}/matches/${matchIds[2]}/complete`, { token: owner.token, body: { scores: [{ gameNumber: 1, score1: 21, score2: 10 }, { gameNumber: 2, score1: 21, score2: 10 }] }, headers: cmd(m.version) }),
        close(leagueId, sessionId, 2),
      ]);
      const after = await loadSession(ctxFor(), leagueId, sessionId);
      const truth = liveStandings(after, await sessionFixtures(ctxFor(), after, await loadRoster(ctxFor(), leagueId)));
      const resultWon = finished.status === 200 && closed.status === 409 && after.state === 'locked' && after.counter === 3;
      const closeWon = closed.status === 200 && finished.status === 409 && finished.body.code === 'SESSION_CLOSED' && after.state === 'closed' && sameRows(after.snapshots.at(-1), truth);
      check(run, 'finalise vs close', resultWon || closeWon, () => `finalise ${finished.status} ${finished.body.code ?? ''}, close ${closed.status} ${closed.body.code ?? ''}, session ${after.state} counter ${after.counter}`);
    }
    expect(violations).toEqual([]);
  }, RACE_TIMEOUT);

  it('reset with close: never a snapshot that counts a withdrawn result', async () => {
    for (let run = 0; run < RUNS; run += 1) {
      const { leagueId, sessionId, matchIds } = await played();
      const m = await getMatch(h, owner, leagueId, matchIds[0]);
      const [reset, closed] = await Promise.all([
        h.call<{ code?: string }>('POST', `/v1/tournaments/${leagueId}/matches/${matchIds[0]}/reset`, { token: owner.token, body: { reason: 'replay' }, headers: cmd(m.resultRevision ?? undefined) }),
        close(leagueId, sessionId, 3),
      ]);
      const after = await loadSession(ctxFor(), leagueId, sessionId);
      const truth = liveStandings(after, await sessionFixtures(ctxFor(), after, await loadRoster(ctxFor(), leagueId)));
      const resetWon = reset.status === 200 && closed.status === 409 && after.state === 'locked' && after.counter === 4;
      const closeWon = closed.status === 200 && reset.status === 409 && reset.body.code === 'SESSION_CLOSED' && after.state === 'closed' && sameRows(after.snapshots.at(-1), truth);
      check(run, 'reset vs close', resetWon || closeWon, () => `reset ${reset.status} ${reset.body.code ?? ''}, close ${closed.status} ${closed.body.code ?? ''}, session ${after.state} counter ${after.counter}`);
    }
    expect(violations).toEqual([]);
  }, RACE_TIMEOUT);

  it('a fixture on court or in progress refuses the close (FIXTURES_IN_PLAY); an unstarted one does not', async () => {
    const { leagueId, sessionId, matchIds } = await played(1);
    const court = expectStatus(await h.call<{ id: string }>('POST', `/v1/tournaments/${leagueId}/courts`, { token: owner.token, body: { name: 'Court 1', number: 1 } }), 201).body.id;
    const m = await getMatch(h, owner, leagueId, matchIds[1]);
    expectStatus(await h.call('POST', `/v1/tournaments/${leagueId}/matches/${matchIds[1]}/start`, { token: owner.token, body: { courtId: court }, headers: cmd(m.version) }), 200);
    const refused = expectStatus(await close(leagueId, sessionId, 1), 409).body as { code?: string; matchIds?: string[] };
    expect(refused).toMatchObject({ code: 'FIXTURES_IN_PLAY', matchIds: [matchIds[1]] });
    const started = await getMatch(h, owner, leagueId, matchIds[1]);
    expectStatus(await h.call('POST', `/v1/tournaments/${leagueId}/matches/${matchIds[1]}/reset`, { token: owner.token, body: { reason: 'not today' }, headers: cmd(started.version) }), 200);
    // Two unstarted fixtures left: the close goes through.
    expectStatus(await close(leagueId, sessionId, 1), 200);
  }, RACE_TIMEOUT);

  it('start with close: never a fixture in progress in a closed session (5a-2c)', async () => {
    for (let run = 0; run < RUNS; run += 1) {
      const { leagueId, sessionId, matchIds } = await played(1);
      const court = expectStatus(await h.call<{ id: string }>('POST', `/v1/tournaments/${leagueId}/courts`, { token: owner.token, body: { name: 'Court 1', number: 1 } }), 201).body.id;
      const m = await getMatch(h, owner, leagueId, matchIds[1]);
      const [started, closed] = await Promise.all([
        h.call<{ code?: string }>('POST', `/v1/tournaments/${leagueId}/matches/${matchIds[1]}/start`, { token: owner.token, body: { courtId: court }, headers: cmd(m.version) }),
        close(leagueId, sessionId, 1),
      ]);
      const after = await loadSession(ctxFor(), leagueId, sessionId);
      const match = await getMatch(h, owner, leagueId, matchIds[1]);
      const startWon = started.status === 200 && closed.status === 409 && after.state === 'locked';
      const closeWon = closed.status === 200 && started.status === 409 && after.state === 'closed' && match.status !== 'in_progress';
      check(run, 'start vs close', startWon || closeWon, () => `start ${started.status} ${started.body.code ?? ''}, close ${closed.status} ${closed.body.code ?? ''}, session ${after.state}, match ${match.status}`);
    }
    expect(violations).toEqual([]);
  }, RACE_TIMEOUT);

  it('an unlocked lineup refuses court commands on its fixtures (5a-2c)', async () => {
    const { leagueId, sessionId, matchIds } = await played(0);
    const court = expectStatus(await h.call<{ id: string }>('POST', `/v1/tournaments/${leagueId}/courts`, { token: owner.token, body: { name: 'Court 1', number: 1 } }), 201).body.id;
    const locked = await loadSession(ctxFor(), leagueId, sessionId);
    expectStatus(await h.call('DELETE', `/v1/tournaments/${leagueId}/league-sessions/${sessionId}/lineup`, { token: owner.token, headers: cmd(locked.ver) }), 200);
    const m = await getMatch(h, owner, leagueId, matchIds[0]);
    const start = await h.call<{ code?: string }>('POST', `/v1/tournaments/${leagueId}/matches/${matchIds[0]}/start`, { token: owner.token, body: { courtId: court }, headers: cmd(m.version) });
    expect(expectStatus(start, 409).body.code).toBe('LINEUP_NOT_LOCKED');
    const call = await h.call<{ code?: string }>('POST', `/v1/tournaments/${leagueId}/courts/${court}/call`, { token: owner.token, body: { matchId: matchIds[0] }, headers: cmd(m.version) });
    expect(expectStatus(call, 409).body.code).toBe('LINEUP_NOT_LOCKED');
    const assign = await h.call<{ code?: string }>('PUT', `/v1/tournaments/${leagueId}/matches/${matchIds[0]}/court-assignment`, { token: owner.token, body: { courtId: court }, headers: cmd(m.version) });
    expect(expectStatus(assign, 409).body.code).toBe('LINEUP_NOT_LOCKED');
  });

  it('two closes: exactly one snapshot', async () => {
    for (let run = 0; run < RUNS; run += 1) {
      const { leagueId, sessionId } = await played();
      const answers = await Promise.all([close(leagueId, sessionId, 3), close(leagueId, sessionId, 3)]);
      const statuses = answers.map((a) => a.status).sort();
      const after = await loadSession(ctxFor(), leagueId, sessionId);
      check(run, 'two closes', statuses[0] === 200 && statuses[1] === 409 && after.snapshots.length === 1, () => `statuses ${statuses.join(', ')}, ${after.snapshots.length} snapshots`);
    }
    expect(violations).toEqual([]);
  }, RACE_TIMEOUT);
});
