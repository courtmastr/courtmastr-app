import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { flushPromises, shallowMount } from '@vue/test-utils';
import FrontDeskCheckInView from '@/features/checkin/views/FrontDeskCheckInView.vue';

const mockDeps = vi.hoisted(() => ({
  processScan: vi.fn(),
  checkInOne: vi.fn(),
  bulkCheckIn: vi.fn(),
  undoItem: vi.fn(),
  undoLatest: vi.fn(),
  undoBulk: vi.fn(),
  showToast: vi.fn(),
  routerPush: vi.fn(),
  fetchTournament: vi.fn(),
  subscribeTournament: vi.fn(),
  tournamentUnsub: vi.fn(),
  subscribeRegistrations: vi.fn(),
  subscribePlayers: vi.fn(),
  registrationUnsub: vi.fn(),
  subscribeAllMatches: vi.fn(),
  matchUnsub: vi.fn(),
  fetchCheckInSummary: vi.fn(),
  checkInSummary: null as { checkedInPlayers: number; totalPlayers: number } | null,
  isAuthenticated: true,
}));

vi.mock('vue-router', () => ({
  useRoute: () => ({
    params: { tournamentId: 't1' },
  }),
  useRouter: () => ({
    push: mockDeps.routerPush,
  }),
}));

vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({
    currentUser: mockDeps.isAuthenticated ? { id: 'admin-1', role: 'admin' } : null,
    isAuthenticated: mockDeps.isAuthenticated,
  }),
}));

vi.mock('@/stores/matches', () => ({
  useMatchStore: () => ({
    matches: [],
    subscribeAllMatches: mockDeps.subscribeAllMatches,
    unsubscribeAll: mockDeps.matchUnsub,
  }),
}));

vi.mock('@/stores/notifications', () => ({
  useNotificationStore: () => ({
    showToast: mockDeps.showToast,
  }),
}));

vi.mock('@/stores/registrations', () => ({
  useRegistrationStore: () => ({
    registrations: [],
    subscribeRegistrations: mockDeps.subscribeRegistrations,
    subscribePlayers: mockDeps.subscribePlayers,
    unsubscribeAll: mockDeps.registrationUnsub,
    fetchCheckInSummary: mockDeps.fetchCheckInSummary,
    get checkInSummary() {
      return mockDeps.checkInSummary;
    },
    checkInRegistration: vi.fn(),
    undoCheckInRegistration: vi.fn(),
    claimPlayerBib: vi.fn(),
  }),
}));

vi.mock('@/stores/tournaments', () => ({
  useTournamentStore: () => ({
    currentTournament: {
      id: 't1',
      name: 'Spring Open',
      startDate: new Date('2026-03-15T00:00:00.000Z'),
    },
    categories: [],
    fetchTournament: mockDeps.fetchTournament,
    subscribeTournament: mockDeps.subscribeTournament,
    unsubscribeAll: mockDeps.tournamentUnsub,
  }),
}));

vi.mock('@/composables/useParticipantResolver', () => ({
  useParticipantResolver: () => ({
    getParticipantName: () => 'Aanya Karthik',
  }),
}));

vi.mock('@/features/checkin/composables/useFrontDeskCheckInWorkflow', async (importOriginal) => ({
  // The counter maths stays real so the PIN desk and the staff desk share it.
  computeFrontDeskStats: (await importOriginal<typeof import('@/features/checkin/composables/useFrontDeskCheckInWorkflow')>()).computeFrontDeskStats,
  useFrontDeskCheckInWorkflow: () => ({
    urgentItems: ref([]),
    recentItems: ref([]),
    bulkRows: ref([]),
    stats: ref({
      approvedTotal: 0,
      checkedIn: 0,
      noShow: 0,
      ratePercent: 0,
    }),
    throughput: ref({
      checkInsLastFiveMinutes: 0,
      avgSecondsPerCheckIn: 0,
    }),
    bulkUndoToken: ref(null),
    processScan: mockDeps.processScan,
    checkInOne: mockDeps.checkInOne,
    bulkCheckIn: mockDeps.bulkCheckIn,
    undoItem: mockDeps.undoItem,
    undoLatest: mockDeps.undoLatest,
    undoBulk: mockDeps.undoBulk,
  }),
}));

const mountView = () => shallowMount(FrontDeskCheckInView, {
  global: {
    renderStubDefaultSlot: true,
    stubs: {
      'v-container': true,
      'v-toolbar': {
        template: "<div class='v-toolbar-stub'><slot /></div>",
      },
      'v-btn': true,
      'v-toolbar-title': true,
      'v-spacer': true,
      'v-btn-toggle': true,
      'v-card': true,
      'v-card-text': true,
      'v-chip': true,
      'v-text-field': true,
      'v-progress-circular': true,
      'v-alert': true,
      'rapid-check-in-panel': true,
      'bulk-check-in-panel': true,
    },
  },
});

interface FrontDeskVm {
  selectedIds: string[];
  handleBulkCheckIn: () => Promise<void>;
  handleScanSubmit: (raw: string) => Promise<void>;
  handleUndoLatestShortcut: () => Promise<void>;
}

describe('FrontDeskCheckInView', () => {
  beforeEach(() => {
    mockDeps.processScan.mockReset().mockResolvedValue({
      registrationId: 'reg-1',
      name: 'Aanya Karthik',
      bibNumber: 101,
    });
    mockDeps.checkInOne.mockReset().mockResolvedValue(undefined);
    mockDeps.bulkCheckIn.mockReset().mockResolvedValue({
      successIds: ['reg-1'],
      failed: [],
      bulkUndoToken: null,
    });
    mockDeps.undoItem.mockReset().mockResolvedValue(undefined);
    mockDeps.undoLatest.mockReset().mockResolvedValue(undefined);
    mockDeps.undoBulk.mockReset().mockResolvedValue({ successIds: ['reg-1'], failed: [] });
    mockDeps.showToast.mockReset();
    mockDeps.routerPush.mockReset();
    mockDeps.fetchTournament.mockReset().mockResolvedValue(undefined);
    mockDeps.subscribeTournament.mockReset();
    mockDeps.tournamentUnsub.mockReset();
    mockDeps.subscribeRegistrations.mockReset();
    mockDeps.subscribePlayers.mockReset();
    mockDeps.registrationUnsub.mockReset();
    mockDeps.subscribeAllMatches.mockReset();
    mockDeps.matchUnsub.mockReset();
    mockDeps.fetchCheckInSummary.mockReset().mockResolvedValue(undefined);
    mockDeps.checkInSummary = null;
    mockDeps.isAuthenticated = true;
  });

  it('shows warning when bulk check-in is triggered without selection', async () => {
    const wrapper = mountView();
    const vm = wrapper.vm as unknown as FrontDeskVm;

    vm.selectedIds = [];
    await vm.handleBulkCheckIn();

    expect(mockDeps.bulkCheckIn).not.toHaveBeenCalled();
    expect(mockDeps.showToast).toHaveBeenCalledWith('warning', 'No participants selected');
  });

  it('surfaces scan ambiguity errors from workflow', async () => {
    mockDeps.processScan.mockRejectedValueOnce(
      new Error('Multiple participants match this name. Type more of the name or use bib number.')
    );

    const wrapper = mountView();
    const vm = wrapper.vm as unknown as FrontDeskVm;

    await vm.handleScanSubmit('a');

    expect(mockDeps.showToast).toHaveBeenCalledWith(
      'error',
      'Multiple participants match this name. Type more of the name or use bib number.'
    );
  });

  it('offers "Check in partner too" after one player of a pair checks in (item 26)', async () => {
    mockDeps.processScan.mockResolvedValueOnce({
      registrationId: 'reg-pair',
      name: 'Chloe Lim',
      bibNumber: 102,
      partnerNotHere: { playerId: 'daniel', name: 'Daniel Okafor' },
    });
    mockDeps.checkInOne.mockResolvedValueOnce({ registrationId: 'reg-pair', name: 'Daniel Okafor', bibNumber: 102, partnerNotHere: null });

    const wrapper = mountView();
    const vm = wrapper.vm as unknown as FrontDeskVm & {
      partnerPrompt: { partnerName: string } | null;
      checkInPartnerToo: () => Promise<void>;
    };
    await vm.handleScanSubmit('Chloe Lim');

    expect(mockDeps.showToast).toHaveBeenCalledWith('success', 'Chloe Lim checked in (Bib 102). Partner Daniel Okafor is not here yet.');
    expect(vm.partnerPrompt?.partnerName).toBe('Daniel Okafor');

    await vm.checkInPartnerToo();
    expect(mockDeps.checkInOne).toHaveBeenCalledWith('daniel', 101);
    expect(vm.partnerPrompt).toBeNull();
  });

  it('uses workflow undoLatest for keyboard shortcut path', async () => {
    const wrapper = mountView();
    const vm = wrapper.vm as unknown as FrontDeskVm;

    await vm.handleUndoLatestShortcut();

    expect(mockDeps.undoLatest).toHaveBeenCalledTimes(1);
    expect(mockDeps.showToast).toHaveBeenCalledWith('success', 'Last check-in undone: the player is absent in all their events today');
  });

  it('opens with one task line and the counts, not a hero card (#254)', () => {
    const wrapper = mountView();

    expect(wrapper.find('.frontdesk-checkin__app-logo').exists()).toBe(true);
    expect(wrapper.text()).toContain('Check-in');
    expect(wrapper.find('[data-testid="checkin-stats"]').exists()).toBe(true);
  });

  it('shows the roster counts to signed-in staff', () => {
    const wrapper = mountView();

    expect(wrapper.find('[data-testid="checkin-rate"]').exists()).toBe(true);
    expect(wrapper.text()).toContain('checked in');
  });

  it('shows no counter on a volunteer PIN desk until the server counts arrive (SEC-08), never 0 of 0', () => {
    mockDeps.isAuthenticated = false;
    const wrapper = mountView();

    expect(wrapper.find('[data-testid="checkin-stats"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="checkin-rate"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('checked in');
    expect(wrapper.text()).not.toContain('no-show');
  });

  it('shows the PIN desk the same people counter as the account view, from the server counts (item 26)', async () => {
    mockDeps.isAuthenticated = false;
    mockDeps.checkInSummary = { checkedInPlayers: 9, totalPlayers: 17 };
    const wrapper = mountView();
    await flushPromises();

    expect(mockDeps.fetchCheckInSummary).toHaveBeenCalledWith('t1');
    expect(wrapper.find('[data-testid="checkin-rate"]').text()).toBe('9 of 17 players checked in · 53%');
    expect(wrapper.text()).not.toContain('no-show');
    expect(wrapper.find('[aria-label="Back to tournament dashboard"]').exists()).toBe(false);
  });

  it('reloads the PIN desk counter after a check-in and an undo', async () => {
    mockDeps.isAuthenticated = false;
    const wrapper = mountView();
    await flushPromises();
    const vm = wrapper.vm as unknown as FrontDeskVm & { handleQuickCheckIn: (id: string) => Promise<void> };
    mockDeps.checkInOne.mockResolvedValueOnce({ registrationId: 'reg-1', name: 'Aanya Karthik', bibNumber: null, partnerNotHere: null });

    await vm.handleQuickCheckIn('reg-1');
    await vm.handleUndoLatestShortcut();

    expect(mockDeps.fetchCheckInSummary).toHaveBeenCalledTimes(3);
  });

  it('counts its own list on a staff desk and never asks for the PIN-desk summary', async () => {
    const wrapper = mountView();
    await flushPromises();

    expect(mockDeps.fetchCheckInSummary).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="checkin-rate"]').text()).toBe('0 of 0 players checked in · 0%');
    expect(wrapper.find('[aria-label="Back to tournament dashboard"]').exists()).toBe(true);
  });
});
