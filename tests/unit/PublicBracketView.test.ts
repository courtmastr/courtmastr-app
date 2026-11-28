import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, shallowMount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import PublicBracketView from '@/features/public/views/PublicBracketView.vue';
import {
  makePublicTournament,
  publicFixtures,
  publicReadModelsModule,
  resetPublicFixtures,
} from '@tests/fixtures/publicReadModels';

const runtime = {
  canInstall: false,
};

const mockDeps = vi.hoisted(() => ({
  installApp: vi.fn(),
  dismissInstallPrompt: vi.fn(),
}));

vi.mock('vue-router', () => ({
  useRoute: () => ({
    params: { tournamentId: 't1' },
    query: {},
  }),
}));

vi.mock('@/services/publicReadModels', async () => (await import('@tests/fixtures/publicReadModels')).publicReadModelsModule);

vi.mock('@/composables/usePwaInstallPrompt', () => ({
  usePwaInstallPrompt: () => ({
    canInstall: {
      get value() {
        return runtime.canInstall;
      },
    },
    installApp: mockDeps.installApp,
    dismiss: mockDeps.dismissInstallPrompt,
  }),
}));

const mountView = () =>
  shallowMount(PublicBracketView, {
    global: {
      stubs: [
        'v-container',
        'v-row',
        'v-col',
        'v-card',
        'v-card-text',
        'v-select',
        'v-btn',
        'v-icon',
        'v-skeleton-loader',
        'PoolsTab',
        'BracketTab',
        'TournamentPublicShell',
      ],
    },
  });

const unwrapBoolean = (value: unknown): boolean => {
  if (typeof value === 'boolean') return value;
  if (value && typeof value === 'object' && 'value' in value) {
    return Boolean((value as { value?: unknown }).value);
  }
  return false;
};

describe('PublicBracketView', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    resetPublicFixtures();
    runtime.canInstall = false;
    publicFixtures.aliases = { t1: 'spring-open' };
    publicFixtures.tournament = makePublicTournament();
    mockDeps.installApp.mockReset().mockResolvedValue(true);
    mockDeps.dismissInstallPrompt.mockReset();
  });

  it('marks tournament as not found when the tournament is not public', async () => {
    publicFixtures.tournament = null;
    publicFixtures.aliases = {};

    const wrapper = mountView();
    await flushPromises();

    const vm = wrapper.vm as unknown as { notFound: boolean | { value: boolean } };
    expect(unwrapBoolean(vm.notFound)).toBe(true);
    wrapper.unmount();
  });

  it('loads the first category bracket read model after the tournament resolves', async () => {
    publicFixtures.tournament = makePublicTournament({
      categories: [
        { id: 'cat-1', name: "Men's Singles" },
        { id: 'cat-2', name: "Women's Singles" },
      ],
    });
    publicFixtures.brackets = {
      'cat-1|': { categoryId: 'cat-1', pools: [], bracket: null },
    };

    const wrapper = mountView();
    await flushPromises();

    const vm = wrapper.vm as unknown as { selectedCategory: string | null | { value: string | null } };
    expect(publicReadModelsModule.fetchPublicTournament).toHaveBeenCalledWith('spring-open', null);
    expect(publicReadModelsModule.fetchPublicBracket).toHaveBeenCalledWith('spring-open', 'cat-1', null, null);
    const selected = vm.selectedCategory;
    expect(typeof selected === 'object' && selected !== null ? selected.value : selected).toBe('cat-1');
    wrapper.unmount();
  });

  it('exposes install prompt state for bracket spectator banner rendering', async () => {
    runtime.canInstall = true;

    const wrapper = mountView();
    await flushPromises();

    const vm = wrapper.vm as unknown as {
      showInstallPrompt: boolean | { value: boolean };
    };

    expect(unwrapBoolean(vm.showInstallPrompt)).toBe(true);
    wrapper.unmount();
  });
});
