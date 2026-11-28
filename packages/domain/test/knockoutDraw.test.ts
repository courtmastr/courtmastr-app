import { describe, expect, it } from 'vitest';
import {
  advancingPerPool,
  applyTieResolutions,
  computeEliminationPreview,
  crossPoolDraw,
  CUT_TIE_ID,
  findQualifierCutTies,
  drawEntriesFor,
  findUnbreakableQualifierTies,
  firstRoundMatchLabel,
  standardSlotSeeds,
  tieResolutionProblem,
  type DrawEntry,
  type PoolLevelParticipant,
  type PoolStandingsMatch,
} from '../src';

const entry = (registrationId: string, poolId: string, poolRank: number, globalRank: number): DrawEntry => ({ registrationId, poolId, poolRank, globalRank });

/** Round-1 pairs of a slot list. */
const pairs = (slots: (string | null)[]): [string | null, string | null][] =>
  Array.from({ length: slots.length / 2 }, (_, i) => [slots[2 * i], slots[2 * i + 1]]);

const participant = (registrationId: string, poolId: string, poolRank: number, stats: Partial<PoolLevelParticipant> = {}): PoolLevelParticipant => ({
  registrationId,
  participantName: registrationId,
  played: 2,
  matchesWon: 1,
  matchesLost: 1,
  matchPoints: 3,
  gamesWon: 2,
  gamesLost: 2,
  gameDifference: 0,
  pointsFor: 80,
  pointsAgainst: 80,
  pointDifference: 0,
  poolId,
  poolLabel: `Pool ${poolId}`,
  poolRank,
  globalRank: poolRank,
  seed: null,
  winRate: 50,
  ...stats,
});

const win = (winnerId: string, loserId: string): PoolStandingsMatch => ({
  participant1Id: winnerId,
  participant2Id: loserId,
  winnerId,
  status: 'completed',
  scores: [{ score1: 21, score2: 15 }],
});

describe('crossPoolDraw (T-08)', () => {
  it('lays out a standard bracket', () => {
    expect(standardSlotSeeds(4)).toEqual([1, 4, 2, 3]);
    expect(standardSlotSeeds(8)).toEqual([1, 8, 4, 5, 2, 7, 3, 6]);
  });

  it('crosses two pools: A1 v B2 and B1 v A2, whatever the runners-up global order', () => {
    for (const [a2, b2] of [[3, 4], [4, 3]]) {
      const slots = crossPoolDraw([entry('A1', 'A', 1, 2), entry('B1', 'B', 1, 1), entry('A2', 'A', 2, a2), entry('B2', 'B', 2, b2)]);
      expect(pairs(slots)).toEqual([['B1', 'A2'], ['A1', 'B2']]);
    }
  });

  it('puts runners-up in the opposite half from their own pool winner with three pools and byes', () => {
    const slots = crossPoolDraw([
      entry('A1', 'A', 1, 1), entry('B1', 'B', 1, 2), entry('C1', 'C', 1, 3),
      entry('B2', 'B', 2, 4), entry('A2', 'A', 2, 5), entry('C2', 'C', 2, 6),
    ]);
    expect(slots).toHaveLength(8);
    const half = (id: string) => (slots.indexOf(id) < 4 ? 0 : 1);
    for (const pool of ['A', 'B', 'C']) expect(half(`${pool}1`)).not.toBe(half(`${pool}2`));
    // The two best winners get the byes.
    expect(pairs(slots).filter(([x, y]) => x === null || y === null).flat().filter(Boolean).sort()).toEqual(['A1', 'B1']);
  });

  it('caps the draw at the bracket size', () => {
    const slots = crossPoolDraw(
      [entry('A1', 'A', 1, 1), entry('B1', 'B', 1, 2), entry('A2', 'A', 2, 3), entry('B2', 'B', 2, 4), entry('A3', 'A', 3, 5)],
      { bracketSize: 4 },
    );
    expect(slots).not.toContain('A3');
  });

  it('labels first-round matches', () => {
    expect(firstRoundMatchLabel(2, 0)).toBe('Semi-final 1');
    expect(firstRoundMatchLabel(4, 2)).toBe('Quarter-final 3');
    expect(firstRoundMatchLabel(1, 0)).toBe('Final');
    expect(firstRoundMatchLabel(8, 4)).toBe('Match 5');
  });
});

describe('unbreakable qualifier ties (PD-3)', () => {
  // Pool A: a full three-way tie (each beat one other by the same score); Pool B: clear order.
  const pools = [
    participant('a1', 'A', 1), participant('a2', 'A', 2), participant('a3', 'A', 3),
    participant('b1', 'B', 1, { matchesWon: 2, matchPoints: 4, gameDifference: 4 }),
    participant('b2', 'B', 2),
    participant('b3', 'B', 3, { matchesWon: 0, matchPoints: 2, gameDifference: -4 }),
  ];
  const matches = [win('a1', 'a2'), win('a2', 'a3'), win('a3', 'a1'), win('b1', 'b2'), win('b1', 'b3'), win('b2', 'b3')];

  it('finds a three-way tie across the cut and how many places it decides', () => {
    expect(findUnbreakableQualifierTies(pools, matches, 2)).toEqual([
      { poolId: 'A', poolLabel: 'Pool A', places: 2, registrationIds: ['a1', 'a2', 'a3'] },
    ]);
  });

  it('R-03: a global cut that splits a tied pool asks too, at the number that pool sends through', () => {
    for (const mode of ['global_top_n', 'pool_first_global'] as const) {
      const advancing = computeEliminationPreview(pools, 4, mode).advancing.map((p) => p.registrationId);
      const ties = findUnbreakableQualifierTies(pools, matches, advancingPerPool(pools, advancing));
      expect(ties).toHaveLength(1);
      expect(ties[0].poolId).toBe('A');
      expect(ties[0].places).toBe(advancing.filter((id) => id.startsWith('a')).length);
    }
    // A cut that takes the whole tied pool (or none of it) decides nothing.
    expect(findUnbreakableQualifierTies(pools, matches, advancingPerPool(pools, ['a1', 'a2', 'a3', 'b1']))).toEqual([]);
  });

  it('R-03: findQualifierCutTies reports a tie across pools at a global cut line and keeps each pool place in the draw', () => {
    const level = [
      participant('c1', 'C', 1, { matchesWon: 2, matchPoints: 4, gameDifference: 4, globalRank: 1 }),
      participant('c2', 'C', 2, { globalRank: 3 }),
      participant('c3', 'C', 3, { matchesWon: 0, matchPoints: 2, gameDifference: -4, globalRank: 5 }),
      participant('d1', 'D', 1, { matchesWon: 2, matchPoints: 4, gameDifference: 4, globalRank: 2 }),
      participant('d2', 'D', 2, { globalRank: 4 }),
      participant('d3', 'D', 3, { matchesWon: 0, matchPoints: 2, gameDifference: -4, globalRank: 6 }),
    ];
    const played = [win('c1', 'c2'), win('c1', 'c3'), win('c2', 'c3'), win('d1', 'd2'), win('d1', 'd3'), win('d2', 'd3')];
    const ties = findQualifierCutTies(level, played, 'global_top_n', 3);
    expect(ties).toEqual([{ poolId: CUT_TIE_ID, poolLabel: 'Last qualifying places', places: 1, registrationIds: ['c2', 'd2'] }]);
    expect(findQualifierCutTies(level, played, 'global_top_n', 4)).toEqual([]);
    expect(findQualifierCutTies(level, played, 'top_n_per_pool', 2)).toEqual([]);
    const resolution = { poolId: CUT_TIE_ID, advancingRegistrationIds: ['d2'], method: 'organizer' as const };
    const qualifiers = applyTieResolutions(['c1', 'd1', 'c2'], ties, [resolution]);
    expect(qualifiers.sort()).toEqual(['c1', 'd1', 'd2']);
    expect(drawEntriesFor(qualifiers, level, ties, [resolution]).find((e) => e.registrationId === 'd2')?.poolRank).toBe(2);
  });

  it('does not block when head-to-head separates level teams', () => {
    const two = [participant('x1', 'X', 1, { matchesWon: 2, matchPoints: 4, gameDifference: 4 }), participant('x2', 'X', 2), participant('x3', 'X', 3)];
    expect(findUnbreakableQualifierTies(two, [win('x2', 'x3')], 2)).toEqual([]);
  });

  it('#285: head-to-head separates a pool tie at the cut, but never ranks teams of different pools', () => {
    const level = [
      participant('e1', 'E', 1, { globalRank: 1 }),
      participant('f1', 'F', 1, { globalRank: 2 }),
      participant('e2', 'E', 2, { globalRank: 3 }),
      participant('f2', 'F', 2, { globalRank: 4 }),
    ];
    const played = [win('e1', 'e2'), win('f1', 'f2')];
    // Per pool: e1 beat e2 and f1 beat f2, so no pool tie.
    expect(findQualifierCutTies(level, played, 'top_n_per_pool', 1)).toEqual([]);
    // Global: all four are level on every statistic and never all met, so the organizer decides (R-03).
    expect(findQualifierCutTies(level, played, 'global_top_n', 2)).toEqual([
      { poolId: CUT_TIE_ID, poolLabel: 'Last qualifying places', places: 2, registrationIds: ['e1', 'f1', 'e2', 'f2'] },
    ]);
  });

  it('validates and applies a resolution, and the chosen teams take the tied places in the draw', () => {
    const [tie] = findUnbreakableQualifierTies(pools, matches, 2);
    expect(tieResolutionProblem(tie, undefined)).toContain('Choose who advances');
    expect(tieResolutionProblem(tie, { poolId: 'A', advancingRegistrationIds: ['a1'], method: 'organizer' })).toContain('exactly 2');
    expect(tieResolutionProblem(tie, { poolId: 'A', advancingRegistrationIds: ['a1', 'b2'], method: 'organizer' })).toContain('only the tied');
    const resolution = { poolId: 'A', advancingRegistrationIds: ['a3', 'a2'], method: 'lots' as const };
    expect(tieResolutionProblem(tie, resolution)).toBeNull();
    const qualifiers = applyTieResolutions(['b1', 'a1', 'b2', 'a2'], [tie], [resolution]);
    expect(qualifiers.sort()).toEqual(['a2', 'a3', 'b1', 'b2']);
    const entries = drawEntriesFor(qualifiers, pools, [tie], [resolution]);
    expect(entries.find((e) => e.registrationId === 'a3')?.poolRank).toBe(1);
    expect(entries.find((e) => e.registrationId === 'a2')?.poolRank).toBe(2);
    expect(pairs(crossPoolDraw(entries)).every(([x, y]) => x?.[0] !== y?.[0])).toBe(true);
  });
});
