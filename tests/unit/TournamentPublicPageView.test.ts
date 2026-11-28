import { flushPromises, shallowMount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import TournamentPublicPageView from '@/features/public/views/TournamentPublicPageView.vue';
import { makePublicTournament, publicFixtures, resetPublicFixtures } from '@tests/fixtures/publicReadModels';
import type { PublicTournamentSnapshot } from '@/services/publicReadModels';

const runtime = vi.hoisted(() => ({
  routerPush: vi.fn(),
  routerReplace: vi.fn(),
  query: {} as Record<string, string>,
}));

vi.mock('vue-router', () => ({
  useRoute: () => ({
    params: { slug: 'tnf' },
    query: runtime.query,
  }),
  useRouter: () => ({
    push: runtime.routerPush,
    replace: runtime.routerReplace,
  }),
}));

vi.mock('gsap', () => ({
  gsap: {
    to: vi.fn(),
    from: vi.fn(),
    fromTo: vi.fn(),
    timeline: vi.fn(() => ({
      from: function () { return this; },
    })),
    matchMedia: vi.fn(() => ({
      add: vi.fn(),
    })),
    context: vi.fn((callback: () => void) => {
      callback();
      return { revert: vi.fn() };
    }),
  },
}));

vi.mock('@/services/publicReadModels', async () => (await import('@tests/fixtures/publicReadModels')).publicReadModelsModule);

const stubs = {
  PublicPageHeader: true,
  CategorySelector: true,
  ScheduleTab: true,
  PoolsTab: true,
  StandingsTab: true,
  BracketTab: true,
  AddToHomeScreen: true,
  Transition: false,
  'v-icon': true,
  'v-progress-circular': true,
};

describe('TournamentPublicPageView', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    resetPublicFixtures();
    publicFixtures.tournament = makePublicTournament({ id: 't-1', slug: 'tnf', name: 'TNF Badminton - 2026' });
    publicFixtures.snapshot = {
      meta: {
        tournamentId: 't-1',
        slug: 'tnf',
        name: 'TNF Badminton - 2026',
        startDate: '2026-03-01',
        endDate: '2026-03-02',
        pushedAt: '2026-03-01T08:00:00.000Z',
      },
      categories: [
        {
          id: 'cat-1',
          name: "Men's Doubles",
          format: 'pool_to_elimination',
          schedule: [],
          pools: [],
          standings: [],
        },
      ],
    } satisfies PublicTournamentSnapshot;
    runtime.routerPush.mockReset();
    runtime.routerReplace.mockReset();
    runtime.query = {};
  });

  it('renders the Bracket tab inside the public page and puts the tab in the URL (#284)', async () => {
    const wrapper = shallowMount(TournamentPublicPageView, { global: { stubs } });

    await flushPromises();

    const vm = wrapper.vm as unknown as {
      activeTab: number;
      switchTab: (index: number) => void;
    };

    vm.switchTab(3);
    await flushPromises();

    expect(runtime.routerPush).not.toHaveBeenCalled();
    expect(runtime.routerReplace).toHaveBeenCalledWith({ query: { tab: 'bracket', category: 'cat-1' } });
    expect(vm.activeTab).toBe(3);
    wrapper.unmount();
  });

  it('opens on the tab and division a shared link names', async () => {
    runtime.query = { tab: 'bracket', category: 'cat-1' };
    const wrapper = shallowMount(TournamentPublicPageView, { global: { stubs } });

    await flushPromises();

    expect((wrapper.vm as unknown as { activeTab: number }).activeTab).toBe(3);
    // The bracket renders in place, under the same header and tabs.
    expect(wrapper.find('bracket-tab-stub').exists()).toBe(true);
    expect(wrapper.find('public-page-header-stub').exists()).toBe(true);
    wrapper.unmount();
  });

  it('shows no Standings tab for a knockout-only division (#285)', async () => {
    const snapshot = publicFixtures.snapshot as PublicTournamentSnapshot;
    snapshot.categories[0].format = 'single_elimination';
    const wrapper = shallowMount(TournamentPublicPageView, { global: { stubs } });

    await flushPromises();

    expect(wrapper.findAll('.pub-tab').map((t) => t.text())).toEqual(['Schedule', 'Bracket']);
    wrapper.unmount();
  });

  it('marks only the active section tab with aria-current', async () => {
    const wrapper = shallowMount(TournamentPublicPageView, {
      global: {
        stubs: {
          PublicPageHeader: true,
          CategorySelector: true,
          ScheduleTab: true,
          PoolsTab: true,
          StandingsTab: true,
          BracketTab: true,
          AddToHomeScreen: true,
          Transition: false,
          'v-icon': true,
          'v-progress-circular': true,
        },
      },
    });

    await flushPromises();

    const current = (): string[] =>
      wrapper.findAll('.pub-tab').filter((t) => t.attributes('aria-current') === 'page').map((t) => t.text());

    expect(current()).toEqual(['Schedule']);

    // No pools in this snapshot, so the Pools tab is hidden (#251) and Standings is the second tab.
    await wrapper.findAll('.pub-tab')[1].trigger('click');
    expect(current()).toEqual(['Standings']);
    wrapper.unmount();
  });
});
