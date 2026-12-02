import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { flushPromises, shallowMount } from '@vue/test-utils';
import SelfCheckInView from '@/features/checkin/views/SelfCheckInView.vue';
import TournamentPublicShell from '@/components/common/TournamentPublicShell.vue';
import type { SelfCheckInCandidate } from '@/features/checkin/composables/useSelfCheckIn';

const mockDeps = vi.hoisted(() => ({
  search: vi.fn(),
  submit: vi.fn(),
  fetchTournament: vi.fn(),
  subscribeTournament: vi.fn(),
  unsubscribeTournament: vi.fn(),
  loadVolunteerTournament: vi.fn(),
  requestSession: vi.fn(),
}));

const authRuntime = vi.hoisted(() => ({
  isAuthenticated: true,
  hasKioskSession: false,
  isSuperAdmin: true,
  orgMemberships: [] as unknown[],
  tournamentRole: (): string | null => null,
  currentUser: { email: 'ada@example.com' },
}));

const playerRuntime = vi.hoisted(() => ({
  load: vi.fn(),
  checkIn: vi.fn(),
  state: 'ready' as string,
  data: null as Record<string, unknown> | null,
}));

vi.mock('@/stores/auth', () => ({
  useAuthStore: () => authRuntime,
}));

vi.mock('@/stores/volunteerAccess', () => ({
  useVolunteerAccessStore: () => ({
    currentSession: null,
    hasValidSession: () => authRuntime.hasKioskSession,
    requestSession: mockDeps.requestSession,
  }),
}));

const candidatesRef = ref<SelfCheckInCandidate[]>([]);
const loadingRef = ref(false);
const submittingRef = ref(false);
const errorRef = ref<string | null>(null);

vi.mock('vue-router', () => ({
  useRoute: () => ({
    params: { tournamentId: 't1' },
  }),
}));

vi.mock('@/features/checkin/composables/useSelfCheckIn', () => ({
  useSelfCheckIn: () => ({
    candidates: candidatesRef,
    loading: loadingRef,
    submitting: submittingRef,
    error: errorRef,
    search: mockDeps.search,
    submit: mockDeps.submit,
  }),
}));

vi.mock('@/features/checkin/composables/usePlayerSelfCheckIn', async () => {
  const { ref, computed } = await import('vue');
  return {
    usePlayerSelfCheckIn: () => ({
      data: ref(playerRuntime.data),
      firstMatch: ref(null),
      state: computed(() => playerRuntime.state),
      submitting: ref(false),
      submitError: ref(null),
      load: playerRuntime.load,
      checkIn: playerRuntime.checkIn,
    }),
  };
});

vi.mock('@/stores/tournaments', () => ({
  useTournamentStore: () => ({
    currentTournament: {
      id: 't1',
      name: 'Spring Open',
      startDate: new Date('2026-03-15T00:00:00.000Z'),
    },
    fetchTournament: mockDeps.fetchTournament,
    subscribeTournament: mockDeps.subscribeTournament,
    loadVolunteerTournament: mockDeps.loadVolunteerTournament,
    unsubscribeAll: mockDeps.unsubscribeTournament,
  }),
}));

const baseCandidate: SelfCheckInCandidate = {
  registrationId: 'reg-1',
  categoryId: 'cat-1',
  categoryName: 'Mixed Doubles',
  displayName: 'Aanya Karthik / Tejas Mayavanshi',
  partnerName: 'Tejas Mayavanshi',
  playerId: 'p1',
  partnerPlayerId: 'p2',
  status: 'approved',
};

const mountView = (renderSlots = false) => shallowMount(SelfCheckInView, {
  global: {
    renderStubDefaultSlot: renderSlots,
    stubs: [
      'v-container',
      'v-row',
      'v-col',
      'v-card',
      'v-card-title',
      'v-card-subtitle',
      'v-card-text',
      'v-text-field',
      'v-progress-linear',
      'v-alert',
      'v-list',
      'v-list-item',
      'v-list-item-title',
      'v-list-item-subtitle',
      'v-chip',
      'v-btn',
    ],
  },
});

interface SelfCheckInVm {
  query: string;
  selected: SelfCheckInCandidate | null;
  canCheckInMe: boolean;
  feedback: string;
  feedbackType: 'success' | 'info' | 'error';
  selectCandidate: (candidate: SelfCheckInCandidate, index?: number) => void;
  handleSearchKeydown: (event: KeyboardEvent) => void;
  checkInMe: () => Promise<void>;
  checkInMeAndPartner: () => Promise<void>;
}

describe('SelfCheckInView', () => {
  beforeEach(() => {
    candidatesRef.value = [baseCandidate];
    loadingRef.value = false;
    submittingRef.value = false;
    errorRef.value = null;
    mockDeps.search.mockReset().mockResolvedValue(undefined);
    mockDeps.submit.mockReset();
    mockDeps.fetchTournament.mockReset().mockResolvedValue(undefined);
    mockDeps.subscribeTournament.mockReset();
    mockDeps.unsubscribeTournament.mockReset();
    mockDeps.requestSession.mockReset();
    authRuntime.isAuthenticated = true;
    authRuntime.hasKioskSession = false;
    authRuntime.isSuperAdmin = true;
    playerRuntime.load.mockReset().mockResolvedValue(undefined);
    playerRuntime.checkIn.mockReset();
    playerRuntime.state = 'ready';
    playerRuntime.data = null;
  });

  it('gives a signed-in player their own check-in and never reads the staff tournament (item 15)', async () => {
    authRuntime.isSuperAdmin = false;
    const wrapper = mountView();
    await flushPromises();

    const vm = wrapper.vm as unknown as { playerMode: boolean };
    expect(vm.playerMode).toBe(true);
    expect(playerRuntime.load).toHaveBeenCalled();
    expect(mockDeps.fetchTournament).not.toHaveBeenCalled();
  });

  it('tells the player self check-in is off and shows no check-in button (PD-4)', async () => {
    authRuntime.isSuperAdmin = false;
    playerRuntime.state = 'disabled';
    playerRuntime.data = {
      tournament: { id: 't1', name: 'Spring Open', slug: 'spring-open', status: 'active' },
      selfCheckInEnabled: false,
      dateKey: '2026-11-28',
      entries: [{ registrationId: 'r1', categoryId: 'c1', categoryName: "Men's Singles", partnerName: null, status: 'approved', checkInOpen: true, checkedIn: false, checkedInAt: null, bibNumber: null }],
    };
    const wrapper = mountView(true);
    await flushPromises();

    expect(wrapper.text()).toContain('Self check-in is off for this tournament. See the front desk.');
    expect(wrapper.find('[data-testid="player-check-in"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('not allowed');
  });

  it('renders inside the public shell, one header with the tournament name (redesign PR 6)', async () => {
    const wrapper = mountView();
    await flushPromises();

    expect(mockDeps.fetchTournament).toHaveBeenCalledWith('t1');
    const shell = wrapper.findComponent(TournamentPublicShell);
    expect(shell.exists()).toBe(true);
    expect(shell.props('tournamentName')).toBe('Spring Open');
    expect(shell.props('pageTitle')).toBe('Check-in');
    expect(shell.props('showReviews')).toBe(false);
  });

  it('asks for the front-desk PIN on an unattended kiosk and starts a kiosk-mode session', async () => {
    authRuntime.isAuthenticated = false;
    mockDeps.requestSession.mockResolvedValueOnce({ tournamentId: 't1', role: 'checkin', sessionToken: 'tok', pinRevision: 1, expiresAtMs: Date.now() + 60_000, mode: 'kiosk' });
    mockDeps.loadVolunteerTournament.mockResolvedValueOnce(undefined);
    const wrapper = mountView();
    await flushPromises();

    expect(mockDeps.fetchTournament).not.toHaveBeenCalled();
    const vm = wrapper.vm as unknown as { kioskLocked: boolean; kioskPin: string; unlockKiosk: () => Promise<void> };
    expect(vm.kioskLocked).toBe(true);
    vm.kioskPin = '482913';
    await vm.unlockKiosk();

    expect(mockDeps.requestSession).toHaveBeenCalledWith(expect.objectContaining({
      tournamentId: 't1',
      role: 'checkin',
      pin: '482913',
      mode: 'kiosk',
    }));
  });

  it('shows waiting-for-partner message when single participant checks in first', async () => {
    mockDeps.submit.mockResolvedValueOnce({
      registrationId: 'reg-1',
      status: 'approved',
      waitingForPartner: true,
      requiredParticipantIds: ['p1', 'p2'],
      presentParticipantIds: ['p1'],
    });

    const wrapper = mountView();
    const vm = wrapper.vm as unknown as SelfCheckInVm;
    vm.selectCandidate(baseCandidate);

    await vm.checkInMe();

    expect(mockDeps.submit).toHaveBeenCalledWith({
      registrationId: 'reg-1',
      participantIds: ['p1'],
    });
    expect(vm.feedbackType).toBe('info');
    expect(vm.feedback).toContain('Partner still needs to check in');
  });

  it('submits both participant ids for partner check-in path', async () => {
    mockDeps.submit.mockResolvedValueOnce({
      registrationId: 'reg-1',
      status: 'checked_in',
      waitingForPartner: false,
      requiredParticipantIds: ['p1', 'p2'],
      presentParticipantIds: ['p1', 'p2'],
    });

    const wrapper = mountView();
    const vm = wrapper.vm as unknown as SelfCheckInVm;
    vm.selectCandidate(baseCandidate);

    await vm.checkInMeAndPartner();

    expect(mockDeps.submit).toHaveBeenCalledWith({
      registrationId: 'reg-1',
      participantIds: ['p1', 'p2'],
    });
    expect(vm.feedbackType).toBe('success');
    expect(vm.feedback).toContain('and partner are checked in');
  });

  it('uses arrow-key navigation to select matching participants', () => {
    candidatesRef.value = [
      baseCandidate,
      {
        ...baseCandidate,
        registrationId: 'reg-2',
        displayName: 'Aanya Krishnan / Rhea Patel',
      },
    ];

    const wrapper = mountView();
    const vm = wrapper.vm as unknown as SelfCheckInVm;
    vm.query = 'aanya';

    vm.handleSearchKeydown({
      key: 'ArrowDown',
      preventDefault: vi.fn(),
    } as unknown as KeyboardEvent);
    expect(vm.selected?.registrationId).toBe('reg-1');

    vm.handleSearchKeydown({
      key: 'ArrowDown',
      preventDefault: vi.fn(),
    } as unknown as KeyboardEvent);
    expect(vm.selected?.registrationId).toBe('reg-2');
  });

  it('disables check-in actions for already checked-in participants', () => {
    const wrapper = mountView();
    const vm = wrapper.vm as unknown as SelfCheckInVm;

    vm.selectCandidate({
      ...baseCandidate,
      status: 'checked_in',
    });

    expect(vm.canCheckInMe).toBe(false);
  });
});
