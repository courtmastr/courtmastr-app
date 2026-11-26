import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, shallowMount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import type { Match } from '@/types';
import PublicScoringView from '@/features/public/views/PublicScoringView.vue';
import {
  makePublicMatch,
  makePublicTournament,
  publicFixtures,
  resetPublicFixtures,
} from '@tests/fixtures/publicReadModels';

const runtime = {
  canInstall: false,
  authenticated: false,
  canScore: false,
};

const mockDeps = vi.hoisted(() => ({
  routerPush: vi.fn(),
  installApp: vi.fn(),
  dismissInstallPrompt: vi.fn(),
}));

vi.mock('vue-router', () => ({
  useRoute: () => ({
    params: { tournamentId: 't1' },
    query: {},
    path: '/tournaments/t1/score',
  }),
  useRouter: () => ({
    push: mockDeps.routerPush,
  }),
}));

vi.mock('@/services/publicReadModels', async () => (await import('@tests/fixtures/publicReadModels')).publicReadModelsModule);

vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({
    get isAuthenticated() {
      return runtime.authenticated;
    },
    canScoreTournament: () => runtime.canScore,
  }),
}));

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
  shallowMount(PublicScoringView, {
    global: {
      stubs: [
        'v-container',
        'v-row',
        'v-col',
        'v-card',
        'v-card-text',
        'v-card-item',
        'v-card-title',
        'v-card-subtitle',
        'v-list',
        'v-btn',
        'v-chip',
        'v-icon',
        'v-avatar',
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

describe('PublicScoringView', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    resetPublicFixtures();
    runtime.canInstall = false;
    runtime.authenticated = false;
    runtime.canScore = false;
    publicFixtures.aliases = { t1: 'spring-open' };
    publicFixtures.tournament = makePublicTournament();
    publicFixtures.courts = [{
      id: 'court-1',
      name: 'Court 1',
      status: 'available',
      currentMatch: makePublicMatch({ id: 'm-ready', courtId: 'court-1', court: 'Court 1' }),
      nextMatch: null,
    }];
    mockDeps.routerPush.mockReset();
    mockDeps.installApp.mockReset().mockResolvedValue(true);
    mockDeps.dismissInstallPrompt.mockReset();
  });

  it('shows not-found state when the tournament is not public', async () => {
    publicFixtures.tournament = null;
    publicFixtures.aliases = {};

    const wrapper = mountView();
    await flushPromises();

    const vm = wrapper.vm as unknown as { notFound: boolean | { value: boolean } };
    expect(unwrapBoolean(vm.notFound)).toBe(true);
    wrapper.unmount();
  });

  it('sends anonymous viewers to the scorekeeper PIN before scoring a match', async () => {
    const wrapper = mountView();
    await flushPromises();

    const vm = wrapper.vm as unknown as {
      scorableMatches: Match[] | { value: Match[] };
      selectMatch: (match: Match) => void;
    };
    const matches = Array.isArray(vm.scorableMatches) ? vm.scorableMatches : vm.scorableMatches.value;
    expect(matches.map((m) => m.id)).toEqual(['m-ready']);

    vm.selectMatch(matches[0]);

    expect(mockDeps.routerPush).toHaveBeenCalledWith({
      path: '/tournaments/t1/scoring-access',
      query: { redirect: '/tournaments/t1/scoring-kiosk/matches/m-ready/score' },
    });
    wrapper.unmount();
  });

  it('opens the staff scorer for a signed-in scorekeeper', async () => {
    runtime.authenticated = true;
    runtime.canScore = true;

    const wrapper = mountView();
    await flushPromises();

    const vm = wrapper.vm as unknown as {
      scorableMatches: Match[] | { value: Match[] };
      selectMatch: (match: Match) => void;
    };
    const matches = Array.isArray(vm.scorableMatches) ? vm.scorableMatches : vm.scorableMatches.value;
    vm.selectMatch(matches[0]);

    expect(mockDeps.routerPush).toHaveBeenCalledWith({
      path: '/tournaments/t1/matches/m-ready/score',
      query: { category: 'cat-1' },
    });
    wrapper.unmount();
  });

  it('exposes live-match state for shell live badge rendering', async () => {
    publicFixtures.live = [makePublicMatch({ id: 'm-live', status: 'in_progress' })];

    const wrapper = mountView();
    await flushPromises();

    const vm = wrapper.vm as unknown as {
      hasLiveMatches: boolean | { value: boolean };
    };

    expect(unwrapBoolean(vm.hasLiveMatches)).toBe(true);
    wrapper.unmount();
  });

  it('exposes install prompt state for public scoring banner rendering', async () => {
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
