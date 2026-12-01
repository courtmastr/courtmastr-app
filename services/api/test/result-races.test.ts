// @vitest-environment node
// Race suite (spec 04, section 7): a result correction against a concurrent floor or scoring command, RACE_RUNS runs
// per scenario (default 10), each on a fresh four-player knockout. After every run the stored state must match one of
// the allowed outcomes; anything else is a violation. Same harness as floor-races.test.ts: the fake's transactWrite
// waits a moment so the concurrent request reads first, and cancelled transactions are counted.
// Not covered here yet: `generateLevels` against a pool correction (needs a pool-and-levels fixture).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TransactItem } from '../src/data/table';
import { startHarness, type Harness, type TestUser } from './support/harness';
import { cmd, completeWith, createCourt, expectStatus, generate, getMatch, workspace, type MatchView } from './support/workspace';

const RUNS = Number(process.env.RACE_RUNS ?? 10);
const RACE_TIMEOUT = 15 * 60_000;

interface Problem {
  readonly code?: string;
  readonly affected?: { matchId: string }[];
}

let h: Harness;
let owner: TestUser;
let tournamentId: string;
let courtNumber = 0;
let cancelled = 0;
const violations: string[] = [];

beforeAll(async () => {
  const unlimited = ['correctMatchResult', 'assignMatchCourt', 'recordPoint', 'getMatch', 'startMatch'] as const;
  h = await startHarness({ rateLimitOverrides: Object.fromEntries(unlimited.map((op) => [op, null])) });
  owner = await h.user('result-race-owner');
  const orgId = await h.org(owner);
  tournamentId = (await h.tournament(owner, orgId, { settings: { minRestTimeMinutes: 0, gamesPerMatch: 3, pointsToWin: 5, mustWinBy: 2, maxPoints: 7 } })).id;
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
  console.info(`result races: ${RUNS} runs per scenario; ${cancelled} transactions cancelled by a concurrent write; ${violations.length} violations${violations.length > 0 ? `:\n${violations.join('\n')}` : ''}`);
  await h.close();
});

const matchPath = (matchId: string, suffix = ''): string => `/v1/tournaments/${tournamentId}/matches/${matchId}${suffix}`;
const flipped = { scores: [{ gameNumber: 1, score1: 1, score2: 5 }, { gameNumber: 2, score1: 2, score2: 5 }], reason: 'scores were swapped' };
const correct = (matchId: string, revision: number, body: Record<string, unknown> = flipped) =>
  h.call<Problem>('POST', matchPath(matchId, '/corrections'), { token: owner.token, body, headers: cmd(revision) });
const revisionCount = async (matchId: string): Promise<number> =>
  expectStatus(await h.call<{ items: unknown[] }>('GET', matchPath(matchId, '/revisions'), { token: owner.token }), 200).body.items.length;

/** A four-player knockout with both semifinals played (participant 1 won each): revision 1 on SF1 and SF2. */
const playedSemis = async (): Promise<{ semi1: MatchView; final: MatchView }> => {
  const ws = await workspace(h, owner, tournamentId, 4, { seeded: true });
  const bracket = await generate(h, owner, ws);
  const [semi1, semi2] = bracket.matches.filter((m) => m.round === 1);
  expectStatus(await completeWith(h, owner, tournamentId, semi1, 'participant1', 5), 200);
  expectStatus(await completeWith(h, owner, tournamentId, semi2, 'participant1', 5), 200);
  return { semi1, final: bracket.matches.find((m) => m.round === 2) as MatchView };
};

const check = (run: number, scenario: string, ok: boolean, detail: () => string): void => {
  if (!ok) violations.push(`${scenario} run ${run}: ${detail()}`);
};

describe('result races (spec 04)', () => {
  it('"assign the final to a court" with "correct SF1": the correction wins and the assign is refused, or the assign wins and the correction asks', async () => {
    for (let run = 0; run < RUNS; run += 1) {
      const { semi1, final } = await playedSemis();
      const court = await createCourt(h, owner, tournamentId, 200 + ++courtNumber);
      const finalNow = await getMatch(h, owner, tournamentId, final.id);
      const [assign, correction] = await Promise.all([
        h.call('PUT', matchPath(final.id, '/court-assignment'), { token: owner.token, body: { courtId: court }, headers: cmd(finalNow.version) }),
        correct(semi1.id, 1),
      ]);
      const sf1 = await getMatch(h, owner, tournamentId, semi1.id);
      const after = await getMatch(h, owner, tournamentId, final.id);
      const revs = await revisionCount(semi1.id);
      const correctionWon = correction.status === 200 && assign.status !== 200 && sf1.resultRevision === 2 && revs === 2 && !after.courtId;
      const assignWon =
        assign.status === 200 && correction.status === 409 && correction.body.code === 'DOWNSTREAM_STARTED' && sf1.resultRevision === 1 && revs === 1 && after.courtId === court;
      check(run, 'assign vs correct', correctionWon || assignWon, () => `assign ${assign.status}, correction ${correction.status} ${correction.body.code ?? ''}, SF1 revision ${sf1.resultRevision} (${revs} stored), final court ${after.courtId ?? 'none'}`);
    }
    expect(violations).toEqual([]);
  }, RACE_TIMEOUT);

  it('a confirmed correction with a point on the final: the point is discarded with the reset, or refused after it', async () => {
    for (let run = 0; run < RUNS; run += 1) {
      const { semi1, final } = await playedSemis();
      const court = await createCourt(h, owner, tournamentId, 200 + ++courtNumber);
      const finalNow = await getMatch(h, owner, tournamentId, final.id);
      expectStatus(await h.call('POST', matchPath(final.id, '/start'), { token: owner.token, body: { courtId: court }, headers: cmd(finalNow.version) }), 200);
      const started = await getMatch(h, owner, tournamentId, final.id);
      const point = { seq: (started.lastSeq ?? 0) + 1, side: 'participant1', delta: 1, gameNumber: 1 };
      const [correction, scored] = await Promise.all([
        correct(semi1.id, 1, { ...flipped, confirmedAffected: [final.id] }),
        h.call('POST', matchPath(final.id, '/points'), { token: owner.token, body: point, headers: cmd() }),
      ]);
      const after = await getMatch(h, owner, tournamentId, final.id);
      const points = (after.scores ?? []).reduce((sum, g) => sum + g.score1 + g.score2, 0);
      // The correction must win (the confirmed list is unchanged by a point); the final is reset either way.
      const ok = correction.status === 200 && after.status !== 'in_progress' && points === 0 && !after.courtId;
      check(run, 'correct vs point', ok, () => `correction ${correction.status} ${correction.body.code ?? ''}, point ${scored.status}, final ${after.status} with ${points} points on ${after.courtId ?? 'no court'}`);
    }
    expect(violations).toEqual([]);
  }, RACE_TIMEOUT);

  it('two corrections naming revision 1: exactly one wins, the other gets 412', async () => {
    for (let run = 0; run < RUNS; run += 1) {
      const { semi1 } = await playedSemis();
      const sameWinner = (reason: string) => ({ scores: [{ gameNumber: 1, score1: 5, score2: 3 }, { gameNumber: 2, score1: 5, score2: 1 }], reason });
      const answers = await Promise.all([correct(semi1.id, 1, sameWinner('window A')), correct(semi1.id, 1, sameWinner('window B'))]);
      const statuses = answers.map((a) => a.status).sort();
      const revs = await revisionCount(semi1.id);
      const sf1 = await getMatch(h, owner, tournamentId, semi1.id);
      check(run, 'two corrections', statuses[0] === 200 && statuses[1] === 412 && revs === 2 && sf1.resultRevision === 2, () => `statuses ${statuses.join(', ')}, ${revs} revisions stored, SF1 revision ${sf1.resultRevision}`);
    }
    expect(violations).toEqual([]);
  }, RACE_TIMEOUT);
});
