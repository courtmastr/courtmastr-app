import { describe, expect, it, vi } from 'vitest';
import { shallowMount } from '@vue/test-utils';
import AlertsPanel from '@/features/tournaments/components/AlertsPanel.vue';

vi.mock('@/composables/useMatchDisplay', () => ({
  useMatchDisplay: () => ({
    getMatchDisplayName: (match: { id?: string }) => `Match ${match.id ?? ''}`,
  }),
}));

vi.mock('@/composables/useDurationFormatter', () => ({
  useDurationFormatter: () => ({
    formatDuration: (minutes: number) => `${Math.round(minutes)} min`,
  }),
}));

interface AlertsPanelVm {
  alerts: Array<{
    type: string;
    title: string;
    message: string;
  }>;
  handleAlertClick: (alert: { type: string; message: string }) => void;
}

const mountPanel = (
  recentAutoAssignDecision?: { title: string; message: string; severity: 'info' | 'warning' },
  extra: { courts?: unknown[]; matches?: unknown[] } = {},
) =>
  shallowMount(AlertsPanel, {
    props: {
      courts: (extra.courts ?? []) as never[],
      matches: (extra.matches ?? []) as never[],
      assignmentGateSummary: {
        blocked: 6,
        blockedByCheckIn: 4,
        blockedBySchedule: 1,
        blockedByPublish: 1,
      },
      recentAutoAssignDecision,
      getCategoryName: () => 'Category',
    },
    global: {
      stubs: [
        'v-icon',
        'v-chip',
        'v-spacer',
        'v-list',
        'v-list-item',
        'v-list-item-title',
        'v-list-item-subtitle',
        'v-divider',
        'v-btn',
      ],
    },
  });

describe('AlertsPanel assignment gate alerts', () => {
  it('shows a check-in blocker alert with the waiting count', () => {
    const wrapper = mountPanel();
    const vm = wrapper.vm as unknown as AlertsPanelVm;

    const blockerAlert = vm.alerts.find((alert) => alert.type === 'assignment_blocked');
    expect(blockerAlert).toBeDefined();
    expect(blockerAlert?.title).toBe('4 matches are waiting for check-in');
  });

  it('turns unpublished matches into a "Publish schedule" action row (T-10)', () => {
    const wrapper = mountPanel();
    const vm = wrapper.vm as unknown as AlertsPanelVm & {
      alerts: Array<{ type: string; title: string; message: string; action?: { label: string; handler: () => void } }>;
    };

    const publishAlert = vm.alerts.find((alert) => alert.type === 'schedule_unpublished');
    expect(publishAlert?.title).toBe('1 match has no published time');
    expect(publishAlert?.message).toBe('Publish the schedule to assign courts.');
    expect(publishAlert?.action?.label).toBe('Publish schedule');

    vm.handleAlertClick(publishAlert!);
    expect(wrapper.emitted('publishSchedule')?.length).toBe(1);
  });

  it('collapses identical free-court rows into one', () => {
    const wrapper = mountPanel(undefined, {
      courts: [
        { id: 'c1', name: 'Court 1', status: 'available' },
        { id: 'c2', name: 'Court 2', status: 'available' },
        { id: 'c3', name: 'Court 3', status: 'available' },
      ],
      matches: [{ id: 'm1', categoryId: 'cat', status: 'ready', courtId: 'c9', scores: [] }],
    });
    const vm = wrapper.vm as unknown as AlertsPanelVm;

    const idle = vm.alerts.filter((alert) => alert.type === 'idle_court');
    expect(idle).toHaveLength(1);
    expect(idle[0].title).toBe('3 courts free');
  });

  it('emits goToCheckIn when assignment blocker alert is clicked', () => {
    const wrapper = mountPanel();
    const vm = wrapper.vm as unknown as AlertsPanelVm;

    const blockerAlert = vm.alerts.find((alert) => alert.type === 'assignment_blocked');
    expect(blockerAlert).toBeDefined();

    vm.handleAlertClick(blockerAlert!);

    expect(wrapper.emitted('goToCheckIn')).toBeTruthy();
    expect(wrapper.emitted('goToCheckIn')?.length).toBe(1);
  });

  it('prepends the latest auto-assign decision as an organizer-visible alert', () => {
    const wrapper = mountPanel({
      title: 'Auto-assign skipped blocked match',
      message: 'Skipped MD #2: Waiting for check-in. Auto-assigned MD #3 to Court 1.',
      severity: 'warning',
    });
    const vm = wrapper.vm as unknown as AlertsPanelVm;

    expect(vm.alerts[0]).toMatchObject({
      type: 'auto_assign_decision',
      title: 'Auto-assign skipped blocked match',
      message: 'Skipped MD #2: Waiting for check-in. Auto-assigned MD #3 to Court 1.',
    });
  });
});
