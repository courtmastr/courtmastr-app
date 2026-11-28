import { describe, expect, it } from 'vitest';
import {
  computeEliminationPreview,
  nearestBracketSize,
  quickPickSizes,
  suggestBracketFormat,
  type PoolLevelParticipant,
} from '../src';

const participant = (registrationId: string, poolId: string, poolRank: number, globalRank: number): PoolLevelParticipant => ({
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
  poolLabel: poolId,
  poolRank,
  globalRank,
  seed: null,
  winRate: 50,
});

describe('pool cut / advancement rules', () => {
  it('finds the nearest perfect bracket size at or below n', () => {
    expect(nearestBracketSize(12)).toBe(8);
    expect(nearestBracketSize(16)).toBe(16);
    expect(nearestBracketSize(1)).toBe(1);
  });

  it('offers perfect sizes plus the total as quick picks', () => {
    expect(quickPickSizes(12)).toEqual([2, 4, 8, 12]);
    expect(quickPickSizes(8)).toEqual([2, 4, 8]);
  });

  it('suggests single elimination for perfect sizes and small fields, double otherwise', () => {
    expect(suggestBracketFormat(8)).toMatchObject({ format: 'single_elimination', isPerfectBracket: true });
    expect(suggestBracketFormat(5)).toMatchObject({ format: 'single_elimination', isPerfectBracket: false });
    expect(suggestBracketFormat(6)).toMatchObject({ format: 'double_elimination', isPerfectBracket: false });
  });

  const field = [
    participant('a1', 'A', 1, 1),
    participant('b1', 'B', 1, 3),
    participant('a2', 'A', 2, 2),
    participant('b2', 'B', 2, 4),
    participant('a3', 'A', 3, 5),
  ];

  it('global_top_n takes the best N by global rank', () => {
    const preview = computeEliminationPreview(field, 2, 'global_top_n');
    expect(preview.advancing.map((p) => p.registrationId)).toEqual(['a1', 'a2']);
    expect(preview.suggestedCount).toBe(2);
  });

  it('pool_first_global puts every pool winner ahead of every runner-up', () => {
    const preview = computeEliminationPreview(field, 2, 'pool_first_global');
    expect(preview.advancing.map((p) => p.registrationId)).toEqual(['a1', 'b1']);
  });

  it('top_n_per_pool treats count as qualifiers per pool', () => {
    const preview = computeEliminationPreview(field, 2, 'top_n_per_pool');
    expect(preview.advancing.map((p) => p.registrationId)).toEqual(['a1', 'b1', 'a2', 'b2']);
    expect(preview.eliminated.map((p) => p.registrationId)).toEqual(['a3']);
    expect(preview.suggestedFormat).toBe('single_elimination');
  });

  it('clamps the cut to the field size', () => {
    expect(computeEliminationPreview(field, 99, 'global_top_n').advancing).toHaveLength(5);
    expect(computeEliminationPreview(field, 0, 'global_top_n').advancing).toHaveLength(1);
  });
});
