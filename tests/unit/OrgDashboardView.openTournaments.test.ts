import { describe, expect, it, vi, beforeEach } from 'vitest';
import { flushPromises, shallowMount } from '@vue/test-utils';
import { ref } from 'vue';
import OrgDashboardView from '@/features/dashboard/views/OrgDashboardView.vue';

// Issue 261: a player sees tournaments open for registration they have not entered, each linking to its register page.
const state = vi.hoisted(() => ({
  myLoad: vi.fn(),
  openLoad: vi.fn(),
}));

vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/stores/dashboard', () => ({ useDashboardStore: () => ({ refresh: vi.fn() }) }));
vi.mock('@/stores/tournaments', () => ({ useTournamentStore: () => ({ tournaments: [], fetchTournaments: vi.fn() }) }));
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ isSuperAdmin: false, isScorekeeper: false, currentUser: { displayName: 'Pat' } }) }));
vi.mock('@/composables/useMyRegistrations', () => ({
  useMyRegistrations: () => ({
    items: ref([{ tournamentId: 'entered', tournamentName: 'Entered Open', slug: 'entered', state: 'registration', entries: [] }]),
    loading: ref(false),
    load: state.myLoad,
  }),
}));
vi.mock('@/composables/useOpenTournaments', () => ({
  useOpenTournaments: () => ({
    items: ref([
      { id: 'entered', slug: 'entered', name: 'Entered Open', startDate: '2027-03-01T15:00:00.000Z', endDate: '2027-03-01T23:00:00.000Z', org: { slug: 'lakeside', name: 'Lakeside' } },
      { id: 't2', slug: 'spring', name: 'Spring Open', startDate: '2027-04-10T15:00:00.000Z', endDate: '2027-04-11T23:00:00.000Z', location: 'Main Hall', org: { slug: 'lakeside', name: 'Lakeside' } },
    ]),
    load: state.openLoad,
  }),
}));

describe('OrgDashboardView: open for registration (issue 261)', () => {
  beforeEach(() => {
    state.myLoad.mockReset().mockResolvedValue(undefined);
    state.openLoad.mockReset().mockResolvedValue(undefined);
  });

  it('loads the open list for a player and lists only tournaments not yet entered, with a register link', async () => {
    const wrapper = shallowMount(OrgDashboardView, { global: { stubs: { 'v-card': { template: '<div v-bind="$attrs"><slot /></div>' }, 'v-btn': { props: ['to'], template: '<a :href="to"><slot /></a>' } } } });
    await flushPromises();
    expect(state.openLoad).toHaveBeenCalledTimes(1);
    const rows = wrapper.findAll('[data-testid="open-tournament"]');
    expect(rows).toHaveLength(1);
    expect(rows[0].text()).toContain('Spring Open');
    expect(rows[0].text()).toContain('Lakeside');
    expect(rows[0].text()).toContain('Main Hall');
    expect(rows[0].find('a').attributes('href')).toBe('/tournaments/t2/register');
  });
});
