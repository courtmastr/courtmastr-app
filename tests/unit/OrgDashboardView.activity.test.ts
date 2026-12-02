import { describe, expect, it, vi } from 'vitest';
import { flushPromises, shallowMount } from '@vue/test-utils';
import { ref } from 'vue';
import OrgDashboardView from '@/features/dashboard/views/OrgDashboardView.vue';
import { formatMatchDay, formatMatchTime } from '@/utils/dateTime';

// Redesign PR 8: the organizer overview groups recent activity by the viewer's day, newest first, with local times.
const now = new Date();
const at = (daysAgo: number, hour: number): Date => new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, hour, 5);
const activity = [
  { id: 'a3', type: 'x', message: 'Old entry', createdAt: at(3, 9) },
  { id: 'a1', type: 'x', message: 'Morning entry', createdAt: at(0, 0) },
  { id: 'a2', type: 'x', message: 'Yesterday entry', createdAt: at(1, 18) },
];

vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock('@/stores/dashboard', () => ({ useDashboardStore: () => ({ refresh: vi.fn().mockResolvedValue(undefined), recentActivity: activity }) }));
vi.mock('@/stores/tournaments', () => ({ useTournamentStore: () => ({ tournaments: [], fetchTournaments: vi.fn().mockResolvedValue(undefined) }) }));
vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({ isSuperAdmin: true, isScorekeeper: false, isOrganizer: true, currentUser: { displayName: 'Pat' } }),
}));
vi.mock('@/composables/useMyRegistrations', () => ({ useMyRegistrations: () => ({ items: ref([]), load: vi.fn() }) }));
vi.mock('@/composables/useOpenTournaments', () => ({ useOpenTournaments: () => ({ items: ref([]), load: vi.fn() }) }));

describe('OrgDashboardView: recent activity by day', () => {
  it('shows Today, Yesterday, then the day name, each item with its local time', async () => {
    const wrapper = shallowMount(OrgDashboardView, {
      global: {
        stubs: {
          'v-card': { template: '<div v-bind="$attrs"><slot /></div>' },
          'v-list': { template: '<ul><slot /></ul>' },
          'v-list-item': { props: ['title'], template: '<li>{{ title }} <slot name="append" /></li>' },
        },
      },
    });
    await flushPromises();
    const days = wrapper.findAll('.org-dashboard__activity-day');
    expect(days.map((d) => d.find('h2').text())).toEqual(['Today', 'Yesterday', formatMatchDay(at(3, 9))]);
    expect(days[0].text()).toContain('Morning entry');
    expect(days[0].text()).toContain(formatMatchTime(at(0, 0)));
    expect(days[1].text()).toContain('Yesterday entry');
    expect(days[2].text()).toContain('Old entry');
  });
});
