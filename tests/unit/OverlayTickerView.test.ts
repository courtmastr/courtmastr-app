import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import OverlayTickerView from '@/features/overlay/views/OverlayTickerView.vue';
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
    path: '/overlay/t1/ticker',
  }),
}));

vi.mock('@/services/publicReadModels', async () => (await import('@tests/fixtures/publicReadModels')).publicReadModelsModule);

const makeCourt = (id: string, currentMatch: PublicMatch | null = null, nextMatch: PublicMatch | null = null) => ({
  id,
  name: id.replace('court-', 'Court '),
  status: 'available' as const,
  currentMatch,
  nextMatch,
});

const unwrap = <T>(value: T | { value: T }): T => {
  if (value && typeof value === 'object' && 'value' in value) {
    return (value as { value: T }).value;
  }
  return value as T;
};

const mountView = () => mount(OverlayTickerView);

describe('OverlayTickerView', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    resetPublicFixtures();
    runtime.routeParams = { tournamentId: 't1' };
    runtime.routeQuery = {};
    publicFixtures.tournament = makePublicTournament();
    publicFixtures.aliases = { t1: 'spring-open' };
  });

  it('duplicates ticker items and prioritizes live match on each court', async () => {
    publicFixtures.courts = [
      makeCourt(
        'court-1',
        makePublicMatch({
          id: 'live-1',
          status: 'in_progress',
          games: [{ gameNumber: 2, score1: 14, score2: 12, isComplete: false }],
        }),
        makePublicMatch({ id: 'ready-1' }),
      ),
      makeCourt('court-2', null, makePublicMatch({ id: 'ready-2' })),
    ];

    const wrapper = mountView();
    await flushPromises();

    const vm = wrapper.vm as unknown as {
      tickerItems: Array<{ state: 'live' | 'ready' | 'idle'; key: string; score1?: number; gameNumber?: number }>
        | { value: Array<{ state: 'live' | 'ready' | 'idle'; key: string; score1?: number; gameNumber?: number }> };
      duplicatedTickerItems: Array<unknown> | { value: Array<unknown> };
    };
    const tickerItems = unwrap(vm.tickerItems);

    expect(tickerItems).toHaveLength(2);
    expect(tickerItems[0].state).toBe('live');
    expect(tickerItems[0].key).toContain('live-court-1-live-1');
    expect(tickerItems[0].score1).toBe(14);
    expect(tickerItems[0].gameNumber).toBe(2);
    expect(tickerItems[1].state).toBe('ready');
    expect(tickerItems[1].key).toContain('ready-court-2-ready-2');
    expect(unwrap(vm.duplicatedTickerItems)).toHaveLength(4);
    wrapper.unmount();
  });

  it('maps speed query to ticker duration and falls back to no-courts idle item', async () => {
    publicFixtures.courts = [];

    runtime.routeQuery = { speed: 'slow' };
    const slowWrapper = mountView();
    await flushPromises();
    const slowVm = slowWrapper.vm as unknown as {
      scrollDuration: number | { value: number };
      tickerItems: Array<{ key: string; state: 'idle' }> | { value: Array<{ key: string; state: 'idle' }> };
    };
    expect(unwrap(slowVm.scrollDuration)).toBe(90);
    expect(unwrap(slowVm.tickerItems)[0].key).toBe('no-courts');
    slowWrapper.unmount();

    runtime.routeQuery = { speed: 'fast' };
    const fastWrapper = mountView();
    await flushPromises();
    const fastVm = fastWrapper.vm as unknown as { scrollDuration: number | { value: number } };
    expect(unwrap(fastVm.scrollDuration)).toBe(30);
    fastWrapper.unmount();

    runtime.routeQuery = {};
    const defaultWrapper = mountView();
    await flushPromises();
    const defaultVm = defaultWrapper.vm as unknown as { scrollDuration: number | { value: number } };
    expect(unwrap(defaultVm.scrollDuration)).toBe(60);
    defaultWrapper.unmount();
  });
});
