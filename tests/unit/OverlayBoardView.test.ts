import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import type { Match } from '@/types';
import OverlayBoardView from '@/features/overlay/views/OverlayBoardView.vue';
import {
  makePublicMatch,
  makePublicTournament,
  publicFixtures,
  publicReadModelsModule,
  resetPublicFixtures,
} from '@tests/fixtures/publicReadModels';
import type { PublicMatch } from '@/services/publicReadModels';

const runtime = {
  routeParams: { tournamentId: 't1' } as Record<string, string>,
};

vi.mock('vue-router', () => ({
  useRoute: () => ({
    params: runtime.routeParams,
    query: {},
    path: '/overlay/t1/board',
  }),
}));

vi.mock('@/services/publicReadModels', async () => (await import('@tests/fixtures/publicReadModels')).publicReadModelsModule);

const makeCourt = (n: number, currentMatch: PublicMatch | null = null, nextMatch: PublicMatch | null = null) => ({
  id: `court-${n}`,
  name: `Court ${n}`,
  number: n,
  status: currentMatch ? 'in_use' as const : 'available' as const,
  currentMatch,
  nextMatch,
});

const unwrap = <T>(value: T | { value: T }): T => {
  if (value && typeof value === 'object' && 'value' in value) {
    return (value as { value: T }).value;
  }
  return value as T;
};

const mountView = () => mount(OverlayBoardView, {
  global: {
    stubs: {
      TournamentBrandMark: {
        props: ['tournamentName'],
        template: '<div data-testid="brand-mark">{{ tournamentName }}</div>',
      },
    },
  },
});

describe('OverlayBoardView', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    resetPublicFixtures();
    runtime.routeParams = { tournamentId: 't1' };
    publicFixtures.tournament = makePublicTournament();
    publicFixtures.aliases = { t1: 'spring-open' };
    publicFixtures.courts = [makeCourt(1)];
    publicFixtures.announcements = [{ id: 'a1', text: 'Welcome players', order: 0 }];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('builds court card state with live match precedence over ready match', async () => {
    publicFixtures.courts = [makeCourt(
      1,
      makePublicMatch({ id: 'live-1', status: 'in_progress', courtId: 'court-1' }),
      makePublicMatch({ id: 'ready-1', courtId: 'court-1' }),
    )];

    const wrapper = mountView();
    await flushPromises();

    const vm = wrapper.vm as unknown as {
      courtCards: Array<{ liveMatch: Match | null; readyMatch: Match | null; displayMatch: Match | null }>
        | { value: Array<{ liveMatch: Match | null; readyMatch: Match | null; displayMatch: Match | null }> };
    };
    const courtCards = unwrap(vm.courtCards);

    expect(courtCards).toHaveLength(1);
    expect(courtCards[0].liveMatch?.id).toBe('live-1');
    expect(courtCards[0].readyMatch?.id).toBe('ready-1');
    expect(courtCards[0].displayMatch?.id).toBe('live-1');
    expect(publicReadModelsModule.fetchPublicAnnouncements).toHaveBeenCalledWith('spring-open', null);
    expect(wrapper.text()).toContain('Welcome players');
    expect(wrapper.text()).toContain('Alex Kim');
    wrapper.unmount();
  });

  it('enables carousel paging when more than four courts exist', async () => {
    vi.useFakeTimers();
    publicFixtures.courts = [1, 2, 3, 4, 5].map((n) => makeCourt(n));
    publicFixtures.schedule = {
      tournamentId: 't1',
      nextCursor: null,
      items: [
        makePublicMatch({ id: 'm2', time: '2026-02-27T12:00:00.000Z', courtId: 'court-2' }),
        makePublicMatch({ id: 'm1', time: '2026-02-27T11:00:00.000Z', courtId: 'court-1' }),
      ],
    };

    const wrapper = mountView();
    await flushPromises();

    const vm = wrapper.vm as unknown as {
      shouldUseCarousel: boolean | { value: boolean };
      totalCourtPages: number | { value: number };
      carouselRangeLabel: string | { value: string };
      carouselPage: number | { value: number };
      upNextMatches: Match[] | { value: Match[] };
    };

    expect(unwrap(vm.shouldUseCarousel)).toBe(true);
    expect(unwrap(vm.totalCourtPages)).toBe(2);
    expect(unwrap(vm.carouselRangeLabel)).toBe('COURTS 1-4 OF 5');
    expect(unwrap(vm.upNextMatches).map((m) => m.id)).toEqual(['m1', 'm2']);

    await vi.advanceTimersByTimeAsync(9000);

    expect(unwrap(vm.carouselPage)).toBe(1);
    expect(unwrap(vm.carouselRangeLabel)).toBe('COURTS 5-5 OF 5');
    wrapper.unmount();
  });

  it('renders structured sponsor data without object-string coercion', async () => {
    publicFixtures.tournament = makePublicTournament({
      sponsors: [
        { name: 'Ace Sports', logoUrl: 'https://example.com/ace.png', displayOrder: 0 },
        { name: 'Fallback Sponsor', logoUrl: '', displayOrder: 1 },
      ],
    });

    const wrapper = mountView();
    await flushPromises();

    expect(wrapper.text()).toContain('Fallback Sponsor');
    expect(wrapper.text()).not.toContain('[object Object]');
    wrapper.unmount();
  });
});
