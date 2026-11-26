import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, shallowMount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import HallOfChampionsView from '@/features/public/views/HallOfChampionsView.vue';
import {
  makePublicTournament,
  publicFixtures,
  publicReadModelsModule,
  resetPublicFixtures,
} from '@tests/fixtures/publicReadModels';

const mockDeps = vi.hoisted(() => ({
  setMetadata: vi.fn(),
}));

vi.mock('vue-router', () => ({
  useRoute: () => ({
    params: { tournamentId: 't1' },
    query: {},
  }),
}));

vi.mock('@/services/publicReadModels', async () => (await import('@tests/fixtures/publicReadModels')).publicReadModelsModule);

vi.mock('@/composables/usePublicPageMetadata', () => ({
  usePublicPageMetadata: mockDeps.setMetadata,
}));

interface ChampionCard {
  categoryId: string;
  championName: string;
  runnerUpName: string | null;
  levelLabel: string | null;
  formatLabel: string;
  seasonLabel: string;
}

const readArray = <T>(value: unknown): T[] => {
  if (Array.isArray(value)) return value as T[];
  if (value && typeof value === 'object' && 'value' in value) {
    return ((value as { value?: unknown }).value ?? []) as T[];
  }
  throw new Error('Expected array value');
};

const readBoolean = (value: unknown): boolean => {
  if (typeof value === 'boolean') return value;
  if (value && typeof value === 'object' && 'value' in value) {
    return Boolean((value as { value?: unknown }).value);
  }
  throw new Error('Expected boolean value');
};

const mountView = () =>
  shallowMount(HallOfChampionsView, {
    global: {
      stubs: [
        'TournamentPublicShell',
        'v-row',
        'v-col',
        'v-card',
        'v-card-text',
        'v-icon',
        'v-chip',
        'v-btn',
        'v-avatar',
        'v-skeleton-loader',
      ],
    },
  });

describe('HallOfChampionsView', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    resetPublicFixtures();
    mockDeps.setMetadata.mockReset();
    publicFixtures.aliases = { t1: 'spring-open' };
    publicFixtures.tournament = makePublicTournament({
      categories: [
        { id: 'cat-elim', name: "Men's Singles", format: 'single_elimination' },
        { id: 'cat-rr', name: "Women's Singles", format: 'round_robin' },
        { id: 'cat-level', name: 'Community Levels', format: 'pool_to_elimination' },
      ],
    });
    publicFixtures.champions = {
      tournamentId: 't1',
      categories: [
        { categoryId: 'cat-elim', categoryName: "Men's Singles", champion: 'Alice Adams', runnerUp: 'Brooke Brown' },
        { categoryId: 'cat-rr', categoryName: "Women's Singles", champion: 'Carla Cruz', runnerUp: 'Diana Diaz' },
        { categoryId: 'cat-level', categoryName: 'Community Levels', levelName: 'Advanced', champion: 'Evan Edwards', runnerUp: 'Felix Ford' },
      ],
    };
  });

  it('loads the champions read model across elimination, round-robin, and level scopes', async () => {
    const wrapper = mountView();
    await flushPromises();

    const vm = wrapper.vm as unknown as { champions: unknown };
    const champions = readArray<ChampionCard>(vm.champions);

    expect(publicReadModelsModule.fetchPublicChampions).toHaveBeenCalledWith('spring-open', null);
    expect(mockDeps.setMetadata).toHaveBeenCalledWith(expect.objectContaining({
      canonicalPath: '/tournaments/t1/champions',
    }));
    expect(champions).toHaveLength(3);
    expect(champions.find((entry) => entry.categoryId === 'cat-elim')).toMatchObject({
      championName: 'Alice Adams',
      runnerUpName: 'Brooke Brown',
      formatLabel: 'Single Elimination',
      seasonLabel: '2026 Title Holders',
    });
    expect(champions.find((entry) => entry.categoryId === 'cat-rr')).toMatchObject({
      championName: 'Carla Cruz',
      runnerUpName: 'Diana Diaz',
    });
    expect(champions.find((entry) => entry.categoryId === 'cat-level')).toMatchObject({
      championName: 'Evan Edwards',
      runnerUpName: 'Felix Ford',
      levelLabel: 'Advanced',
    });
    wrapper.unmount();
  });

  it('exposes an empty champions state when no completed title holders exist yet', async () => {
    publicFixtures.champions = {
      tournamentId: 't1',
      categories: [{ categoryId: 'cat-elim', categoryName: "Men's Singles", champion: null, runnerUp: null }],
    };

    const wrapper = mountView();
    await flushPromises();

    const vm = wrapper.vm as unknown as {
      champions: unknown;
      hasChampions: boolean | { value: boolean };
    };

    expect(readArray(vm.champions)).toHaveLength(0);
    expect(readBoolean(vm.hasChampions)).toBe(false);
    wrapper.unmount();
  });

  it('shows not-found state when the tournament is not public', async () => {
    publicFixtures.tournament = null;
    publicFixtures.aliases = {};

    const wrapper = mountView();
    await flushPromises();

    const vm = wrapper.vm as unknown as { notFound: boolean | { value: boolean } };

    expect(readBoolean(vm.notFound)).toBe(true);
    expect(publicReadModelsModule.fetchPublicChampions).not.toHaveBeenCalledWith('t1', null);
    wrapper.unmount();
  });
});
