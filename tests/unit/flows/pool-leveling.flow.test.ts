import { beforeEach, describe, expect, it, vi } from 'vitest';

interface DatasetDoc {
  id: string;
  data: Record<string, unknown>;
}

interface PreviewDataset {
  category: Record<string, unknown>;
  registrations: DatasetDoc[];
  players: DatasetDoc[];
  stages: DatasetDoc[];
  participants: DatasetDoc[];
  matches: DatasetDoc[];
  rounds: DatasetDoc[];
  groups: DatasetDoc[];
  scores: DatasetDoc[];
}

const mockDeps = vi.hoisted(() => ({
  doc: vi.fn(),
  getDoc: vi.fn(),
  getDocs: vi.fn(),
  collection: vi.fn(),
  query: vi.fn(),
  where: vi.fn(),
  aggregateStats: vi.fn(),
  sortWithBWFTiebreaker: vi.fn(),
}));

// The composable reads the category from the tournament store, registrations and players from the registration
// store and the pool stage from the API bracket (toPoolStoredShapes); the dataset below feeds those reads.
const poolState = vi.hoisted(() => ({ dataset: null as unknown }));

vi.mock('@/stores/tournaments', () => ({
  useTournamentStore: () => {
    const dataset = poolState.dataset as PreviewDataset | null;
    return {
      categories: dataset ? [{ ...dataset.category, id: 'cat-1' }] : [],
      fetchTournament: vi.fn(async () => undefined),
    };
  },
}));

vi.mock('@/stores/registrations', () => ({
  useRegistrationStore: () => {
    const dataset = poolState.dataset as PreviewDataset | null;
    return {
      registrations: (dataset?.registrations ?? []).map((entry) => ({ ...entry.data, id: entry.id })),
      players: (dataset?.players ?? []).map((entry) => ({ ...entry.data, id: entry.id })),
      fetchRegistrations: vi.fn(async () => undefined),
      fetchPlayers: vi.fn(async () => undefined),
    };
  },
}));

vi.mock('@/stores/brackets', () => ({
  useBracketStore: () => ({ fetchBracket: vi.fn(async () => ({ matches: [] })) }),
}));

vi.mock('@/features/brackets/utils/bracketData', () => ({
  toPoolStoredShapes: (_bracket: unknown, poolStageId?: number | string | null) => {
    const dataset = poolState.dataset as PreviewDataset | null;
    if (!dataset) return null;
    const stage =
      poolStageId !== null && poolStageId !== undefined
        ? dataset.stages.find((entry) => Number(entry.id) === Number(poolStageId))
        : dataset.stages.find((entry) => entry.data.type === 'round_robin');
    if (!stage) return null;
    const stageId = Number(stage.id);
    const inStage = (entry: DatasetDoc): boolean => Number(entry.data.stage_id ?? stageId) === stageId;
    return {
      matches: dataset.matches.filter(inStage).map((entry) => ({ ...entry.data, id: entry.id })),
      rounds: dataset.rounds.filter(inStage).map((entry) => ({ ...entry.data, id: entry.id })),
      groups: dataset.groups.filter(inStage).map((entry) => ({ ...entry.data, id: entry.id })),
      participantById: new Map(
        dataset.participants.map((entry) => [Number(entry.data.id ?? entry.id), String(entry.data.name)]),
      ),
      scoresByMatchId: new Map(dataset.scores.map((entry) => [entry.id, { ...entry.data, id: entry.id }])),
    };
  },
}));

vi.mock('@/composables/useLeaderboard', () => ({
  aggregateStats: mockDeps.aggregateStats,
  sortWithBWFTiebreaker: mockDeps.sortWithBWFTiebreaker,
}));

import { usePoolLeveling } from '@/composables/usePoolLeveling';

const configureDataset = (dataset: PreviewDataset): void => {
  poolState.dataset = dataset;
};

const makeRegistration = (id: string, playerId: string): DatasetDoc => ({
  id,
  data: {
    id,
    tournamentId: 't-1',
    categoryId: 'cat-1',
    participantType: 'player',
    playerId,
    status: 'approved',
    registeredBy: 'admin-1',
    registeredAt: new Date('2026-02-27T00:00:00.000Z'),
  },
});

const makePlayer = (id: string, firstName: string): DatasetDoc => ({
  id,
  data: {
    id,
    firstName,
    lastName: 'Player',
  },
});

describe('pool leveling integration', () => {
  beforeEach(() => {
    mockDeps.doc.mockReset().mockImplementation((_db, ...segments: string[]) => ({
      path: segments.join('/'),
    }));
    mockDeps.collection.mockReset().mockImplementation((_db, ...segments: string[]) => ({
      path: segments.join('/'),
    }));
    mockDeps.where.mockReset().mockReturnValue({ type: 'where' });
    mockDeps.query.mockReset().mockImplementation((base: { path: string }) => ({
      path: base.path,
    }));
    mockDeps.aggregateStats.mockReset().mockImplementation((poolRegistrations: Array<{ id: string }>) => {
      const stats = new Map<
        string,
        {
          registrationId: string;
          participantName: string;
          matchesWon: number;
          matchPoints: number;
          winRate: number;
          pointDifference: number;
          pointsFor: number;
        }
      >();

      poolRegistrations.forEach((registration, index) => {
        const score = poolRegistrations.length - index;
        stats.set(registration.id, {
          registrationId: registration.id,
          participantName: registration.id,
          matchesWon: score,
          matchPoints: score,
          winRate: score,
          pointDifference: score,
          pointsFor: score * 10,
        });
      });

      return stats;
    });
    mockDeps.sortWithBWFTiebreaker.mockReset().mockImplementation((entries: unknown[]) => ({
      sorted: entries as Array<Record<string, unknown>>,
    }));
    mockDeps.getDoc.mockReset();
    mockDeps.getDocs.mockReset();
  });

  it('marks previews as pending when pool matches are unfinished and recommends global bands for uneven pools', async () => {
    configureDataset({
      category: {
        format: 'pool_to_elimination',
        poolStageId: 1,
      },
      registrations: [
        makeRegistration('reg-1', 'p1'),
        makeRegistration('reg-2', 'p2'),
        makeRegistration('reg-3', 'p3'),
        makeRegistration('reg-4', 'p4'),
      ],
      players: [
        makePlayer('p1', 'A'),
        makePlayer('p2', 'B'),
        makePlayer('p3', 'C'),
        makePlayer('p4', 'D'),
      ],
      stages: [
        { id: '1', data: { id: 1, type: 'round_robin' } },
      ],
      participants: [
        { id: '1', data: { id: 1, name: 'reg-1' } },
        { id: '2', data: { id: 2, name: 'reg-2' } },
        { id: '3', data: { id: 3, name: 'reg-3' } },
        { id: '4', data: { id: 4, name: 'reg-4' } },
      ],
      matches: [
        {
          id: 'm1',
          data: {
            id: 'm1',
            stage_id: 1,
            group_id: 11,
            status: 4,
            opponent1: { id: 1, result: 'win' },
            opponent2: { id: 2, result: 'loss' },
          },
        },
        {
          id: 'm2',
          data: {
            id: 'm2',
            stage_id: 1,
            group_id: 11,
            status: 2,
            opponent1: { id: 1 },
            opponent2: { id: 3 },
          },
        },
        {
          id: 'm3',
          data: {
            id: 'm3',
            stage_id: 1,
            group_id: 12,
            status: 4,
            opponent1: { id: 4, result: 'win' },
            opponent2: { id: null },
          },
        },
      ],
      rounds: [],
      groups: [
        { id: '11', data: { id: 11, stage_id: 1, number: 1 } },
        { id: '12', data: { id: 12, stage_id: 1, number: 2 } },
      ],
      scores: [
        {
          id: 'm1',
          data: {
            status: 'completed',
            winnerId: 'reg-1',
            scores: [{ score1: 21, score2: 17 }],
          },
        },
        {
          id: 'm2',
          data: {
            status: 'ready',
          },
        },
        {
          id: 'm3',
          data: {
            status: 'walkover',
            winnerId: 'reg-4',
          },
        },
      ],
    });

    const leveling = usePoolLeveling();
    const preview = await leveling.generatePreview('t-1', 'cat-1', 3);

    expect(preview.pendingMatches).toBe(1);
    expect(leveling.hasPendingPoolMatches.value).toBe(true);
    expect(preview.recommendedMode).toBe('global_bands');
    expect(preview.defaultPoolMappings).toHaveLength(2);
    expect(preview.suggestedGlobalBands).toEqual([2, 1, 1]);
  });

  it('recommends pool-position mapping when pool sizes are balanced and complete', async () => {
    configureDataset({
      category: {
        format: 'pool_to_elimination',
        poolStageId: 1,
      },
      registrations: [
        makeRegistration('reg-1', 'p1'),
        makeRegistration('reg-2', 'p2'),
        makeRegistration('reg-3', 'p3'),
        makeRegistration('reg-4', 'p4'),
      ],
      players: [
        makePlayer('p1', 'A'),
        makePlayer('p2', 'B'),
        makePlayer('p3', 'C'),
        makePlayer('p4', 'D'),
      ],
      stages: [
        { id: '1', data: { id: 1, type: 'round_robin' } },
      ],
      participants: [
        { id: '1', data: { id: 1, name: 'reg-1' } },
        { id: '2', data: { id: 2, name: 'reg-2' } },
        { id: '3', data: { id: 3, name: 'reg-3' } },
        { id: '4', data: { id: 4, name: 'reg-4' } },
      ],
      matches: [
        {
          id: 'm1',
          data: {
            id: 'm1',
            stage_id: 1,
            group_id: 11,
            status: 4,
            opponent1: { id: 1, result: 'win' },
            opponent2: { id: 2, result: 'loss' },
          },
        },
        {
          id: 'm2',
          data: {
            id: 'm2',
            stage_id: 1,
            group_id: 12,
            status: 4,
            opponent1: { id: 3, result: 'win' },
            opponent2: { id: 4, result: 'loss' },
          },
        },
      ],
      rounds: [],
      groups: [
        { id: '11', data: { id: 11, stage_id: 1, number: 1 } },
        { id: '12', data: { id: 12, stage_id: 1, number: 2 } },
      ],
      scores: [
        {
          id: 'm1',
          data: {
            status: 'completed',
            winnerId: 'reg-1',
            scores: [{ score1: 21, score2: 19 }],
          },
        },
        {
          id: 'm2',
          data: {
            status: 'completed',
            winnerId: 'reg-3',
            scores: [{ score1: 21, score2: 18 }],
          },
        },
      ],
    });

    const leveling = usePoolLeveling();
    const preview = await leveling.generatePreview('t-1', 'cat-1', 3);

    expect(preview.pendingMatches).toBe(0);
    expect(leveling.hasPendingPoolMatches.value).toBe(false);
    expect(preview.recommendedMode).toBe('pool_position');
    expect(preview.participants).toHaveLength(4);
  });
});
