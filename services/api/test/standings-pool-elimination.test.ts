// computeStandings on a pool_to_elimination category (CP-156). Without a phase the scope holds the pool stage AND the
// elimination stage: every participant stays in its pool table, the elimination groups never become "pools", and the
// row totals count every finished match of the category (the legacy app's record). phase=pool stays pool-only.
import { describe, expect, it } from 'vitest';
import type { CategoryRecord, RegistrationRecord, TournamentPlayerRecord } from '../src/data/repositories';
import { computeStandings } from '../src/matches/standings';
import type { MatchStateRecord } from '../src/matches/match-state';

const POOL_STAGE = 's-pool';
const ELIM_STAGE = 's-elim';
const category = { id: 'cat', format: 'pool_to_elimination', poolStageId: POOL_STAGE, eliminationStageId: ELIM_STAGE } as unknown as CategoryRecord;
const regs = ['a1', 'a2', 'a3', 'b1', 'b2', 'b3'];
const registrations = regs.map(
  (id, i) => ({ id, categoryId: 'cat', status: 'approved', teamName: id.toUpperCase(), registeredAt: `2026-01-0${i + 1}T00:00:00.000Z` }) as unknown as RegistrationRecord,
);
const players = new Map<string, TournamentPlayerRecord>();

let n = 0;
const match = (stageId: string, groupId: string, p1: string, p2: string, winner: string | null, extra: Partial<MatchStateRecord> = {}): MatchStateRecord => {
  n += 1;
  return {
    apiMatchId: `m${n}`,
    categoryId: 'cat',
    levelId: null,
    stageId,
    groupId,
    participant1Id: p1,
    participant2Id: p2,
    winnerId: winner,
    status: winner ? 'completed' : 'scheduled',
    scores: winner ? [{ score1: winner === p1 ? 21 : 10, score2: winner === p1 ? 10 : 21, isComplete: true }] : [],
    ver: 1,
    ...extra,
  } as unknown as MatchStateRecord;
};

// Pool A (group g1): a1 > a2 > a3. Pool B (group g2): b1 > b2 > b3. Elimination (group g3 semis and final, group g4
// the third-place match): semis a1-b2 (b2), a2-b1 (a2), final a2-b2 (a2), third place a1-b1 (b1).
const pool = [
  match(POOL_STAGE, 'g1', 'a1', 'a2', 'a1'),
  match(POOL_STAGE, 'g1', 'a1', 'a3', 'a1'),
  match(POOL_STAGE, 'g1', 'a2', 'a3', 'a2'),
  match(POOL_STAGE, 'g2', 'b1', 'b2', 'b1'),
  match(POOL_STAGE, 'g2', 'b1', 'b3', 'b1'),
  match(POOL_STAGE, 'g2', 'b2', 'b3', 'b2'),
];
const elimination = [
  match(ELIM_STAGE, 'g3', 'a1', 'b2', 'b2'),
  match(ELIM_STAGE, 'g3', 'a2', 'b1', 'a2'),
  match(ELIM_STAGE, 'g3', 'a2', 'b2', 'a2'),
  match(ELIM_STAGE, 'g4', 'a1', 'b1', 'b1'),
];
const all = [...pool, ...elimination];
const standings = (phase: 'pool' | 'elimination' | null, matches: readonly MatchStateRecord[] = all) =>
  computeStandings({ category, levelId: null, phase, matches, registrations, players }).rows;

/** Wins and losses per registration over every finished match given (what services/migrate parity counts). */
const record = (matches: readonly MatchStateRecord[]): Map<string, [number, number]> => {
  const out = new Map<string, [number, number]>(regs.map((r) => [r, [0, 0]]));
  for (const ms of matches) {
    if (!ms.winnerId || !ms.participant1Id || !ms.participant2Id) continue;
    const loser = ms.winnerId === ms.participant1Id ? ms.participant2Id : ms.participant1Id;
    (out.get(ms.winnerId) as [number, number])[0] += 1;
    (out.get(loser) as [number, number])[1] += 1;
  }
  return out;
};

describe('computeStandings on a pool_to_elimination category', () => {
  it('without a phase: one row per registration, in its own pool, with totals over every finished match', () => {
    const rows = standings(null);
    expect(rows).toHaveLength(regs.length);
    expect(new Set(rows.map((r) => r.registrationId)).size).toBe(regs.length);
    const expected = record(all);
    for (const r of rows) expect([r.wins, r.losses], r.registrationId).toEqual(expected.get(r.registrationId));
    // Only the two pools appear; the elimination groups are not pool tables.
    expect([...new Set(rows.map((r) => r.poolLabel))]).toEqual(['Pool A', 'Pool B']);
    const poolOf = Object.fromEntries(rows.map((r) => [r.registrationId, r.poolLabel]));
    expect(poolOf).toEqual({ a1: 'Pool A', a2: 'Pool A', a3: 'Pool A', b1: 'Pool B', b2: 'Pool B', b3: 'Pool B' });
  });

  it('without a phase: ranks inside a pool by pool results, not by knockout results', () => {
    const rows = standings(null);
    // a2's overall record (3-1) beats a1's (2-2), but a1 won Pool A.
    expect(rows.filter((r) => r.poolLabel === 'Pool A').map((r) => [r.registrationId, r.rank, r.wins, r.losses])).toEqual([
      ['a1', 1, 2, 2],
      ['a2', 2, 3, 1],
      ['a3', 3, 0, 2],
    ]);
    expect(rows.filter((r) => r.poolLabel === 'Pool B').map((r) => r.registrationId)).toEqual(['b1', 'b2', 'b3']);
  });

  it('regression: a knockout player keeps its pool results (the last match seen no longer moves it to the knockout group)', () => {
    const b1 = standings(null).find((r) => r.registrationId === 'b1');
    // Old behaviour: b1 sat in a "Pool D" (the third-place group, its last match) with only that one win.
    expect(b1).toMatchObject({ poolLabel: 'Pool B', wins: 3, losses: 1 });
  });

  it('phase=pool counts pool matches only, ranked per pool (what decides advancement)', () => {
    const rows = standings('pool');
    const expected = record(pool);
    for (const r of rows) expect([r.wins, r.losses], r.registrationId).toEqual(expected.get(r.registrationId));
    expect(rows.map((r) => [r.poolLabel, r.registrationId, r.rank])).toEqual([
      ['Pool A', 'a1', 1],
      ['Pool A', 'a2', 2],
      ['Pool A', 'a3', 3],
      ['Pool B', 'b1', 1],
      ['Pool B', 'b2', 2],
      ['Pool B', 'b3', 3],
    ]);
  });

  it('phase=elimination ranks only the elimination entrants on elimination matches, without pool labels', () => {
    const rows = standings('elimination');
    expect(rows.map((r) => r.registrationId).sort()).toEqual(['a1', 'a2', 'b1', 'b2']);
    const expected = record(elimination);
    for (const r of rows) expect([r.wins, r.losses], r.registrationId).toEqual(expected.get(r.registrationId));
    expect(rows.every((r) => r.poolLabel === undefined)).toBe(true);
    expect(rows[0]).toMatchObject({ registrationId: 'a2', rank: 1, wins: 2, losses: 0 });
  });

  it('with one pool and a knockout: one "Pool A" table with overall totals, ranked by the pool', () => {
    const onePool = all.map((ms) => (ms.stageId === POOL_STAGE ? { ...ms, groupId: 'g1' } : ms));
    const rows = standings(null, onePool);
    expect(new Set(rows.map((r) => r.poolLabel))).toEqual(new Set(['Pool A']));
    const expected = record(onePool);
    for (const r of rows) expect([r.wins, r.losses], r.registrationId).toEqual(expected.get(r.registrationId));
    // Pool order: a1 and b1 (2-0 each) lead, a2 and b2 (1-1) follow; a2's knockout win does not lift it.
    expect(rows.slice(0, 2).map((r) => r.registrationId).sort()).toEqual(['a1', 'b1']);
  });

  it('only counts the category it is given (callers that pass a whole tournament of matches)', () => {
    const other = match(POOL_STAGE, 'g1', 'a1', 'a3', 'a1', { categoryId: 'other' });
    expect(standings(null, [...all, other])).toEqual(standings(null));
  });

  it('a level scope of elimination groups is one table, never "pools"', () => {
    const levelMatches = elimination.map((ms) => ({ ...ms, levelId: 'lvl', stageId: 's-level' }));
    const rows = computeStandings({ category, levelId: 'lvl', phase: null, matches: [...pool, ...levelMatches], registrations, players }).rows;
    expect(rows.every((r) => r.poolLabel === undefined)).toBe(true);
    const expected = record(elimination);
    for (const r of rows) expect([r.wins, r.losses], r.registrationId).toEqual(expected.get(r.registrationId));
  });
});

describe('computeStandings on a round robin (one stage)', () => {
  it('keeps one table per group and counts every finished match', () => {
    const rr = { id: 'cat', format: 'round_robin', poolStageId: POOL_STAGE, eliminationStageId: null } as unknown as CategoryRecord;
    const rows = computeStandings({ category: rr, levelId: null, phase: null, matches: pool, registrations, players }).rows;
    expect([...new Set(rows.map((r) => r.poolLabel))]).toEqual(['Pool A', 'Pool B']);
    const expected = record(pool);
    for (const r of rows) expect([r.wins, r.losses], r.registrationId).toEqual(expected.get(r.registrationId));
    expect(computeStandings({ category: rr, levelId: null, phase: 'pool', matches: pool, registrations, players }).rows).toEqual(rows);
  });

  it('#285: ranks by head-to-head among the tied and marks only rows level on every tie-break with sharedRank', () => {
    const rr = { id: 'cat', format: 'round_robin', poolStageId: POOL_STAGE, eliminationStageId: null } as unknown as CategoryRecord;
    // Pool A: a circle with the same scores (a1 > a2 > a3 > a1), level on everything. Pool B: b3 and b2 win two each,
    // b2 with the better game difference, but b3 beat b2; b4 and b1 win one each and b4 beat b1.
    const b4 = { id: 'b4', categoryId: 'cat', status: 'approved', teamName: 'B4', registeredAt: '2026-01-07T00:00:00.000Z' } as unknown as RegistrationRecord;
    const close = (p1Wins: boolean) => [
      { gameNumber: 1, score1: p1Wins ? 21 : 19, score2: p1Wins ? 19 : 21, isComplete: true },
      { gameNumber: 2, score1: p1Wins ? 19 : 21, score2: p1Wins ? 21 : 19, isComplete: true },
      { gameNumber: 3, score1: p1Wins ? 21 : 19, score2: p1Wins ? 19 : 21, isComplete: true },
    ];
    const clear = [
      { gameNumber: 1, score1: 21, score2: 10, isComplete: true },
      { gameNumber: 2, score1: 21, score2: 10, isComplete: true },
    ];
    const matches = [
      match(POOL_STAGE, 'g1', 'a1', 'a2', 'a1'),
      match(POOL_STAGE, 'g1', 'a2', 'a3', 'a2'),
      match(POOL_STAGE, 'g1', 'a3', 'a1', 'a3'),
      match(POOL_STAGE, 'g2', 'b3', 'b2', 'b3', { scores: close(true) }),
      match(POOL_STAGE, 'g2', 'b1', 'b3', 'b1', { scores: close(true) }),
      match(POOL_STAGE, 'g2', 'b3', 'b4', 'b3', { scores: close(true) }),
      match(POOL_STAGE, 'g2', 'b2', 'b1', 'b2', { scores: clear }),
      match(POOL_STAGE, 'g2', 'b2', 'b4', 'b2', { scores: clear }),
      match(POOL_STAGE, 'g2', 'b4', 'b1', 'b4', { scores: clear }),
    ];
    const rows = computeStandings({ category: rr, levelId: null, phase: null, matches, registrations: [...registrations, b4], players }).rows;
    expect(rows.filter((r) => r.poolLabel === 'Pool A').map((r) => [r.rank, r.sharedRank])).toEqual([
      [1, 1],
      [2, 1],
      [3, 1],
    ]);
    const poolB = rows.filter((r) => r.poolLabel === 'Pool B');
    expect(poolB.map((r) => [r.registrationId, r.rank, r.sharedRank])).toEqual([
      ['b3', 1, undefined],
      ['b2', 2, undefined],
      ['b4', 3, undefined],
      ['b1', 4, undefined],
    ]);
    expect(poolB[0].wins).toBe(poolB[1].wins);
    expect(poolB[1].setWins - poolB[1].setLosses).toBeGreaterThan(poolB[0].setWins - poolB[0].setLosses);
  });
});
