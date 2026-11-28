import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import ObsScoreBugView from '@/features/obs/views/ObsScoreBugView.vue';
import {
  makePublicMatch,
  makePublicTournament,
  publicFixtures,
  publicReadModelsModule,
  resetPublicFixtures,
} from '@tests/fixtures/publicReadModels';

const runtime = {
  routeParams: { tournamentId: 't1', matchId: 'm1' } as Record<string, string>,
  routeQuery: {} as Record<string, string | undefined>,
};

vi.mock('vue-router', () => ({
  useRoute: () => ({
    params: runtime.routeParams,
    query: runtime.routeQuery,
    path: '/obs/t1/match/m1',
  }),
}));

vi.mock('@/services/publicReadModels', async () => (await import('@tests/fixtures/publicReadModels')).publicReadModelsModule);

const unwrap = <T>(value: T | { value: T }): T => {
  if (value && typeof value === 'object' && 'value' in value) {
    return (value as { value: T }).value;
  }
  return value as T;
};

const mountView = () => mount(ObsScoreBugView);

describe('ObsScoreBugView', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    resetPublicFixtures();
    runtime.routeParams = { tournamentId: 't1', matchId: 'm1' };
    runtime.routeQuery = {};
    publicFixtures.tournament = makePublicTournament();
    publicFixtures.aliases = { t1: 'spring-open' };
    publicFixtures.matches = {
      m1: makePublicMatch({
        status: 'in_progress',
        court: 'Court 1',
        games: [
          { gameNumber: 1, score1: 21, score2: 16, isComplete: true },
          { gameNumber: 2, score1: 19, score2: 21, isComplete: true },
          { gameNumber: 3, score1: 8, score2: 7, isComplete: false },
        ],
      }),
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('maps position query and calculates games won from completed games', async () => {
    runtime.routeQuery = { position: 'top-right', theme: 'light', category: 'cat-1' };

    const wrapper = mountView();
    await flushPromises();

    const vm = wrapper.vm as unknown as {
      position: string | { value: string };
      gamesWon1: number | { value: number };
      gamesWon2: number | { value: number };
      currentGame: { score1: number; score2: number } | { value: { score1: number; score2: number } };
      loading: boolean | { value: boolean };
      p1Name: string | { value: string };
    };
    const currentGame = unwrap(vm.currentGame);

    expect(unwrap(vm.position)).toBe('position-top-right');
    expect(unwrap(vm.gamesWon1)).toBe(1);
    expect(unwrap(vm.gamesWon2)).toBe(1);
    expect(currentGame.score1).toBe(8);
    expect(currentGame.score2).toBe(7);
    expect(unwrap(vm.loading)).toBe(false);
    expect(unwrap(vm.p1Name)).toBe('Alex Kim');
    expect(publicReadModelsModule.fetchPublicMatch).toHaveBeenCalledWith('spring-open', 'm1', null);
    wrapper.unmount();
  });

  it('sets the error state when the public match model is missing', async () => {
    publicFixtures.matches = {};

    const wrapper = mountView();
    await flushPromises();

    const vm = wrapper.vm as unknown as {
      error: string | null | { value: string | null };
      loading: boolean | { value: boolean };
    };

    expect(unwrap(vm.error)).toBe('Match not found');
    expect(unwrap(vm.loading)).toBe(false);
    wrapper.unmount();
  });

  it('renders the CourtMastr watermark overlay', async () => {
    const wrapper = mountView();
    await flushPromises();

    const watermark = wrapper.find('.obs-courtmaster-watermark');
    expect(watermark.exists()).toBe(true);
    expect(wrapper.text()).toContain('CourtMastr');
    const logoSrc = wrapper.find('.obs-courtmaster-watermark__logo').attributes('src');
    expect(logoSrc).toContain('data:image/svg+xml');
    expect(logoSrc).toContain('%23FFFFFF');
    wrapper.unmount();
  });
});
