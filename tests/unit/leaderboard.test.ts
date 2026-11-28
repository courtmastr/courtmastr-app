import { describe, it, expect } from 'vitest';
import type { Registration, Player, Category, Match } from '../../src/types';
import { generateLeaderboard } from '../../src/composables/useLeaderboard';

// Pure aggregation / tie-break tests moved to packages/domain/test/leaderboard.test.ts (ADR-001 E4).

// ============================================
// Test Helpers
// ============================================

function makeReg(id: string, categoryId = 'cat1', playerId?: string): Registration {
  return {
    id,
    tournamentId: 't1',
    categoryId,
    participantType: 'player',
    playerId: playerId ?? id,
    status: 'approved',
    registeredBy: 'admin',
    registeredAt: new Date(),
  };
}

function makePlayer(id: string, first: string, last: string): Player {
  return {
    id,
    firstName: first,
    lastName: last,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

function makeCategory(id: string, format: string): Category {
  return {
    id,
    tournamentId: 't1',
    name: `Category ${id}`,
    type: 'singles',
    gender: 'men',
    ageGroup: 'open',
    format: format as Category['format'],
    seedingEnabled: false,
    status: 'active',
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

function makeStoreMatch(
  id: string,
  categoryId: string,
  p1: string,
  p2: string,
  winner: string,
  games: [number, number][],
  matchNumber = 1,
  overrides: Partial<Match> = {}
): Match {
  return {
    id,
    tournamentId: 't1',
    categoryId,
    round: 1,
    matchNumber,
    bracketPosition: { bracket: 'winners', round: 1, position: matchNumber },
    participant1Id: p1,
    participant2Id: p2,
    winnerId: winner,
    status: 'completed',
    scores: games.map((g, i) => ({
      gameNumber: i + 1,
      score1: g[0],
      score2: g[1],
      winnerId: g[0] > g[1] ? p1 : p2,
      isComplete: true,
    })),
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

describe('generateLeaderboard', () => {
  it('returns ranking metadata for the effective preset and progression mode', async () => {
    const categories = [makeCategory('cat1', 'round_robin')];
    const players = [
      makePlayer('p1', 'Alice', 'A'),
      makePlayer('p2', 'Bob', 'B'),
      makePlayer('p3', 'Cara', 'C'),
    ];
    const registrations = [
      makeReg('r1', 'cat1', 'p1'),
      makeReg('r2', 'cat1', 'p2'),
      makeReg('r3', 'cat1', 'p3'),
    ];
    const matches = [
      makeStoreMatch('m1', 'cat1', 'r1', 'r2', 'r1', [[21, 19], [19, 21], [21, 19]], 1),
      makeStoreMatch('m2', 'cat1', 'r2', 'r3', 'r2', [[21, 5], [21, 5]], 2),
      makeStoreMatch('m3', 'cat1', 'r3', 'r1', 'r3', [[21, 19], [21, 19]], 3),
    ];

    const leaderboard = await generateLeaderboard(
      't1',
      'cat1',
      {
        rankingPreset: 'simple_ladder',
        progressionMode: 'phase_reset',
      },
      { matches, registrations, categories, players }
    );

    expect(leaderboard.rankingPreset).toBe('simple_ladder');
    expect(leaderboard.progressionMode).toBe('phase_reset');
  });

  it('includes category summaries for tournament scope', async () => {
    const categories = [
      makeCategory('cat1', 'round_robin'),
      makeCategory('cat2', 'single_elimination'),
    ];
    const players = [
      makePlayer('p1', 'Alice', 'A'),
      makePlayer('p2', 'Bob', 'B'),
      makePlayer('p3', 'Cara', 'C'),
      makePlayer('p4', 'Dan', 'D'),
    ];
    const registrations = [
      makeReg('r1', 'cat1', 'p1'),
      makeReg('r2', 'cat1', 'p2'),
      makeReg('r3', 'cat2', 'p3'),
      makeReg('r4', 'cat2', 'p4'),
    ];
    const matches = [
      makeStoreMatch('m1', 'cat1', 'r1', 'r2', 'r1', [[21, 17], [21, 19]], 1),
      makeStoreMatch('m2', 'cat2', 'r3', 'r4', 'r3', [[21, 14], [21, 16]], 2),
    ];

    const leaderboard = await generateLeaderboard('t1', undefined, undefined, {
      matches,
      registrations,
      categories,
      players,
    });

    expect(leaderboard.scope).toBe('tournament');
    expect(leaderboard.categories).toBeDefined();
    expect(leaderboard.categories).toHaveLength(2);
    expect(leaderboard.categories!.map((c) => c.categoryId).sort()).toEqual(['cat1', 'cat2']);
  });

  it('respects tournament categoryIds filter and returns matching category summaries', async () => {
    const categories = [
      makeCategory('cat1', 'round_robin'),
      makeCategory('cat2', 'single_elimination'),
    ];
    const players = [
      makePlayer('p1', 'Alice', 'A'),
      makePlayer('p2', 'Bob', 'B'),
      makePlayer('p3', 'Cara', 'C'),
      makePlayer('p4', 'Dan', 'D'),
    ];
    const registrations = [
      makeReg('r1', 'cat1', 'p1'),
      makeReg('r2', 'cat1', 'p2'),
      makeReg('r3', 'cat2', 'p3'),
      makeReg('r4', 'cat2', 'p4'),
    ];
    const matches = [
      makeStoreMatch('m1', 'cat1', 'r1', 'r2', 'r1', [[21, 17], [21, 19]], 1),
      makeStoreMatch('m2', 'cat2', 'r3', 'r4', 'r3', [[21, 14], [21, 16]], 2),
    ];

    const leaderboard = await generateLeaderboard(
      't1',
      undefined,
      { categoryIds: ['cat1'] },
      { matches, registrations, categories, players }
    );

    expect(leaderboard.entries.every((entry) => entry.categoryId === 'cat1')).toBe(true);
    expect(leaderboard.categories).toHaveLength(1);
    expect(leaderboard.categories![0].categoryId).toBe('cat1');
  });

  it('shares equal standing rank when all tie-breakers are exhausted in category scope', async () => {
    const categories = [makeCategory('cat1', 'round_robin')];
    const players = [
      makePlayer('p1', 'Alice', 'A'),
      makePlayer('p2', 'Bob', 'B'),
      makePlayer('p3', 'Cara', 'C'),
    ];
    const registrations = [
      makeReg('r1', 'cat1', 'p1'),
      makeReg('r2', 'cat1', 'p2'),
      makeReg('r3', 'cat1', 'p3'),
    ];
    const matches = [
      makeStoreMatch('m1', 'cat1', 'r1', 'r2', 'r1', [[21, 19]], 1),
      makeStoreMatch('m2', 'cat1', 'r2', 'r3', 'r2', [[21, 19]], 2),
      makeStoreMatch('m3', 'cat1', 'r3', 'r1', 'r3', [[21, 19]], 3),
    ];

    const leaderboard = await generateLeaderboard(
      't1',
      'cat1',
      undefined,
      { matches, registrations, categories, players }
    );

    expect(leaderboard.entries).toHaveLength(3);
    expect(leaderboard.entries.every((entry) => entry.rank === 1)).toBe(true);
    expect(leaderboard.tiebreakerResolutions[0].step).toBe('equal');
  });
});
