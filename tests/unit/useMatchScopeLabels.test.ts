import { describe, expect, it, vi } from 'vitest';
import type { Category, Match } from '@/types';

vi.mock('@/stores/tournaments', () => ({
  useTournamentStore: () => ({ categories: [], fetchCategoryLevels: vi.fn() }),
}));

import { isPoolMatch, resolveMatchScopeLabel } from '@/composables/useMatchScopeLabels';

const baseDate = new Date('2026-11-28T09:00:00.000Z');

const makeCategory = (overrides: Partial<Category> = {}): Category => ({
  id: 'cat-1',
  tournamentId: 't-1',
  name: "Men's Singles",
  type: 'singles',
  gender: 'men',
  ageGroup: 'open',
  format: 'single_elimination',
  seedingEnabled: false,
  status: 'active',
  createdAt: baseDate,
  updatedAt: baseDate,
  ...overrides,
});

const makeMatch = (overrides: Partial<Match> = {}): Match => ({
  id: 'm-1',
  tournamentId: 't-1',
  categoryId: 'cat-1',
  round: 1,
  matchNumber: 1,
  bracketPosition: { bracket: 'winners', round: 1, position: 1 },
  status: 'scheduled',
  scores: [],
  createdAt: baseDate,
  updatedAt: baseDate,
  ...overrides,
});

describe('match scope labels (T-20)', () => {
  it('never labels a knockout match "Pool 0"; it names the round from the final', () => {
    const category = makeCategory();
    const matches = [1, 1, 1, 1, 2, 2, 3].map((round, index) =>
      makeMatch({ id: `m-${index}`, round, matchNumber: index + 1, groupId: '0', stageId: '5' })
    );

    expect(isPoolMatch(matches[0], category)).toBe(false);
    expect(resolveMatchScopeLabel(matches[0], {}, { category, matches })).toBe('Quarter-final');
    expect(resolveMatchScopeLabel(matches[4], {}, { category, matches })).toBe('Semi-final');
    expect(resolveMatchScopeLabel(matches[6], {}, { category, matches })).toBe('Final');
  });

  it('labels pool matches with the pool letter', () => {
    const category = makeCategory({ format: 'pool_to_elimination', poolStageId: 3 });
    const matches = [
      makeMatch({ id: 'a', groupId: '7', stageId: '3' }),
      makeMatch({ id: 'b', groupId: '8', stageId: '3' }),
    ];

    expect(resolveMatchScopeLabel(matches[0], {}, { category, matches })).toBe('Pool A');
    expect(resolveMatchScopeLabel(matches[1], {}, { category, matches })).toBe('Pool B');
  });

  it('treats the elimination stage of a pool event as knockout', () => {
    const category = makeCategory({ format: 'pool_to_elimination', poolStageId: 3, eliminationStageId: 4 });

    expect(isPoolMatch(makeMatch({ groupId: '9', stageId: '4' }), category)).toBe(false);
    expect(isPoolMatch(makeMatch({ groupId: '7', stageId: '3' }), category)).toBe(true);
  });
});
