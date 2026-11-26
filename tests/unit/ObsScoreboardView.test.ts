import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import type { Match } from '@/types';
import ObsScoreboardView from '@/features/obs/views/ObsScoreboardView.vue';
import {
  makePublicMatch,
  makePublicTournament,
  publicFixtures,
  resetPublicFixtures,
} from '@tests/fixtures/publicReadModels';
import type { PublicMatch } from '@/services/publicReadModels';

const runtime = {
  routeParams: { tournamentId: 't1' } as Record<string, string>,
  routeQuery: {} as Record<string, string | undefined>,
};

vi.mock('vue-router', () => ({
  useRoute: () => ({
    params: runtime.routeParams,
    query: runtime.routeQuery,
    path: '/obs/t1/scoreboard',
  }),
}));

vi.mock('@/services/publicReadModels', async () => (await import('@tests/fixtures/publicReadModels')).publicReadModelsModule);

const unwrap = <T>(value: T | { value: T }): T => {
  if (value && typeof value === 'object' && 'value' in value) {
    return (value as { value: T }).value;
  }
  return value as T;
};

const court = (id: string, nextMatch: PublicMatch | null) => ({
  id: `court-${id}`,
  name: `Court ${id}`,
  status: 'available' as const,
  currentMatch: null,
  nextMatch,
});

const mountView = () => mount(ObsScoreboardView);

describe('ObsScoreboardView', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    resetPublicFixtures();
    runtime.routeParams = { tournamentId: 't1' };
    runtime.routeQuery = {};
    publicFixtures.tournament = makePublicTournament();
    publicFixtures.aliases = { t1: 'spring-open' };
  });

  it('filters by category and caps up-next matches to top three', async () => {
    runtime.routeQuery = { category: 'cat-1' };
    publicFixtures.live = [
      makePublicMatch({ id: 'live-cat-1', status: 'in_progress', categoryId: 'cat-1' }),
      makePublicMatch({ id: 'live-cat-2', status: 'in_progress', categoryId: 'cat-2' }),
    ];
    publicFixtures.courts = ['1', '2', '3', '4'].map((n) =>
      court(n, makePublicMatch({ id: `ready-${n}`, categoryId: 'cat-1' })));

    const wrapper = mountView();
    await flushPromises();

    const vm = wrapper.vm as unknown as {
      inProgressMatches: Match[] | { value: Match[] };
      readyMatches: Match[] | { value: Match[] };
      allMatches: Match[] | { value: Match[] };
    };
    const inProgressMatches = unwrap(vm.inProgressMatches);
    const readyMatches = unwrap(vm.readyMatches);

    expect(inProgressMatches).toHaveLength(1);
    expect(inProgressMatches[0].id).toBe('live-cat-1');
    expect(readyMatches.map((match) => match.id)).toEqual(['ready-1', 'ready-2', 'ready-3']);
    expect(unwrap(vm.allMatches)).toHaveLength(4);
    expect(wrapper.text()).toContain('Alex Kim');
    wrapper.unmount();
  });

  it('uses ticker/light query mode and prefers incomplete game for current score', async () => {
    runtime.routeQuery = { mode: 'ticker', theme: 'light' };
    publicFixtures.live = [makePublicMatch({
      id: 'live-score',
      status: 'in_progress',
      games: [
        { gameNumber: 1, score1: 21, score2: 17, isComplete: true },
        { gameNumber: 2, score1: 8, score2: 10, isComplete: false },
      ],
    })];

    const wrapper = mountView();
    await flushPromises();

    const vm = wrapper.vm as unknown as {
      theme: 'light' | 'dark' | { value: 'light' | 'dark' };
      viewMode: 'ticker' | 'full' | { value: 'ticker' | 'full' };
      inProgressMatches: Match[] | { value: Match[] };
      getCurrentGame: (input: Match) => { score1: number; score2: number; gameNumber: number };
      getGamesWon: (input: Match, side: 1 | 2) => number;
    };
    const match = unwrap(vm.inProgressMatches)[0];
    const currentGame = vm.getCurrentGame(match);

    expect(unwrap(vm.theme)).toBe('light');
    expect(unwrap(vm.viewMode)).toBe('ticker');
    expect(currentGame.gameNumber).toBe(2);
    expect(currentGame.score1).toBe(8);
    expect(currentGame.score2).toBe(10);
    expect(vm.getGamesWon(match, 1)).toBe(1);
    expect(vm.getGamesWon(match, 2)).toBe(0);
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
