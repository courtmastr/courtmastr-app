import { beforeEach, describe, expect, it, vi } from 'vitest';
import { shallowMount } from '@vue/test-utils';
import type { Match } from '@/types';
import MatchControlView from '@/features/tournaments/views/MatchControlView.vue';

// The phone layout reads the breakpoint; these tests mount without the Vuetify plugin.
vi.mock('vuetify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vuetify')>()),
  useDisplay: () => ({ xs: { value: false } }),
}));

const runtimeState = {
  isAdmin: false,
  matches: [] as Match[],
  registrations: [] as Array<{ id: string; status?: string; isCheckedIn?: boolean }>,
  routeQuery: {} as Record<string, unknown>,
};

const mockDeps = vi.hoisted(() => ({
  fetchTournament: vi.fn(),
  subscribeTournament: vi.fn(),
  unsubscribeAll: vi.fn(),
  subscribeAllMatches: vi.fn(),
  unsubscribeMatches: vi.fn(),
  checkAndFixConsistency: vi.fn(),
  subscribeRegistrations: vi.fn(),
  subscribePlayers: vi.fn(),
  subscribeActivities: vi.fn(),
  unsubscribeActivities: vi.fn(),
  showToast: vi.fn(),
  routerPush: vi.fn(),
  routerReplace: vi.fn(),
  openDialog: vi.fn(),
  closeDialog: vi.fn(),
  isDialogOpen: vi.fn(() => false),
}));

// E8: commands moved out of the old store into per-resource stores; they share the mock above.
vi.mock('@/stores/scoring', async () => ({ useScoringStore: (await import('@/stores/matches')).useMatchStore }));
// The slice 2 court board has its own tests (useCourtBoard.test.ts); here the view runs on the match list.
vi.mock('@/features/tournaments/composables/useCourtBoard', async () => {
  const { computed } = await import('vue');
  return {
    useCourtBoard: () => ({
      courts: computed(() => []),
      waiting: computed(() => []),
      callableCourts: computed(() => []),
      readyCount: computed(() => 0),
      loaded: computed(() => false),
      error: computed(() => null),
      reloadSoon: () => undefined,
      reload: async () => undefined,
      callMatch: async () => true,
      replaceCall: async () => true,
      undoCall: async () => true,
      startCalled: async () => true,
      isBusy: () => false,
    }),
  };
});
vi.mock('@/stores/courtQueue', async () => ({ useCourtQueueStore: (await import('@/stores/matches')).useMatchStore }));
vi.mock('@/stores/schedule', async () => ({ useMatchScheduleStore: (await import('@/stores/matches')).useMatchStore }));

vi.mock('vue-router', () => ({
  useRoute: () => ({
    params: { tournamentId: 't1' },
    query: runtimeState.routeQuery,
  }),
  useRouter: () => ({
    push: mockDeps.routerPush,
    replace: mockDeps.routerReplace,
  }),
}));

vi.mock('@/stores/tournaments', () => ({
  useTournamentStore: () => ({
    currentTournament: {
      id: 't1',
      name: 'Spring Open',
      settings: {
        matchDurationMinutes: 25,
        emergencyScheduleBufferMinutes: 10,
        autoAssignDueWindowMinutes: 10,
      },
    },
    categories: [
      {
        id: 'cat-1',
        tournamentId: 't1',
        name: "Men's Singles",
      },
    ],
    courts: [],
    fetchTournament: mockDeps.fetchTournament,
    subscribeTournament: mockDeps.subscribeTournament,
    unsubscribeAll: mockDeps.unsubscribeAll,
    releaseCourtManual: vi.fn(),
  }),
}));

vi.mock('@/stores/matches', () => ({
  useMatchStore: () => ({
    matches: runtimeState.matches,
    fetchMatches: vi.fn().mockResolvedValue(undefined),
    subscribeAllMatches: mockDeps.subscribeAllMatches,
    subscribeCategoryMatches: vi.fn(),
    unsubscribeCategoryMatches: vi.fn(),
    unsubscribeAll: mockDeps.unsubscribeMatches,
    checkAndFixConsistency: mockDeps.checkAndFixConsistency,
    assignMatchToCourt: vi.fn(),
    unscheduleMatch: vi.fn(),
    completeMatch: vi.fn(),
  }),
}));

vi.mock('@/stores/registrations', () => ({
  useRegistrationStore: () => ({
    registrations: runtimeState.registrations,
    subscribeRegistrations: mockDeps.subscribeRegistrations,
    subscribePlayers: mockDeps.subscribePlayers,
  }),
}));

vi.mock('@/stores/notifications', () => ({
  useNotificationStore: () => ({
    showToast: mockDeps.showToast,
  }),
}));

vi.mock('@/stores/activities', () => ({
  useActivityStore: () => ({
    activities: [],
    subscribeActivities: mockDeps.subscribeActivities,
    unsubscribe: mockDeps.unsubscribeActivities,
  }),
}));

vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({
    isAdmin: runtimeState.isAdmin,
    canManageTournament: () => runtimeState.isAdmin,
    currentUser: {
      id: runtimeState.isAdmin ? 'admin-1' : 'scorekeeper-1',
      role: runtimeState.isAdmin ? 'admin' : 'scorekeeper',
    },
  }),
}));

vi.mock('@/composables/useParticipantResolver', () => ({
  useParticipantResolver: () => ({
    getParticipantName: (registrationId?: string) => registrationId ?? 'Unknown',
  }),
}));

vi.mock('@/composables/useMatchDisplay', () => ({
  useMatchDisplay: () => ({
    getMatchDisplayName: () => 'Match',
  }),
}));

vi.mock('@/composables/useCategoryStageStatus', () => ({
  useCategoryStageStatus: () => ({
    categoryStageStatuses: { value: [] },
  }),
}));

vi.mock('@/composables/useDialogManager', () => ({
  useDialogManager: () => ({
    open: mockDeps.openDialog,
    close: mockDeps.closeDialog,
    isOpen: mockDeps.isDialogOpen,
  }),
}));

vi.mock('@/composables/useTournamentStateAdvance', () => ({
  useTournamentStateAdvance: () => ({
    advanceState: vi.fn(),
    transitionTo: vi.fn(),
    getNextState: vi.fn(() => null),
  }),
}));

interface MatchControlAssignmentsVm {
  openAssignCourtDialog: (match: Match, options?: { ignoreCheckInGate?: boolean }) => void;
  openScoreDialog: (match: Match) => void;
  openManualScoreDialog: (match: Match) => void;
  getQueueBlockedReason: (match: Match) => string;
  selectedMatch: Match | null;
  selectedCategory: string;
}

const makeMatch = (overrides: Partial<Match> = {}): Match => ({
  id: 'match-1',
  tournamentId: 't1',
  categoryId: 'cat-1',
  round: 1,
  matchNumber: 1,
  bracketPosition: {
    bracket: 'winners',
    round: 1,
    position: 1,
  },
  participant1Id: 'reg-1',
  participant2Id: 'reg-2',
  status: 'ready',
  plannedStartAt: new Date('2026-02-27T10:00:00.000Z'),
  scheduleStatus: 'published',
  scores: [],
  createdAt: new Date('2026-02-27T09:00:00.000Z'),
  updatedAt: new Date('2026-02-27T09:00:00.000Z'),
  ...overrides,
});

const mountView = () =>
  shallowMount(MatchControlView, {
    global: {
      stubs: [
        'v-container',
        'v-row',
        'v-col',
        'v-btn',
        'v-card',
        'v-card-title',
        'v-card-text',
        'v-card-actions',
        'v-chip',
        'v-icon',
        'v-list',
        'v-list-item',
        'v-menu',
        'v-dialog',
        'v-select',
        'v-text-field',
        'v-data-table',
        'v-tooltip',
        'v-toolbar',
        'v-toolbar-title',
        'v-spacer',
        'v-btn-toggle',
        'v-progress-linear',
        'v-radio-group',
        'v-radio',
        'v-tabs',
        'v-tab',
        'v-window',
        'v-window-item',
        'v-switch',
        'v-alert',
        'BaseDialog',
        'FilterBar',
        'AssignCourtDialog',
        'SelectMatchForCourtDialog',
        'ScheduleMatchDialog',
        'ManualScoreDialog',
        'CourtGrid',
        'ReadyQueue',
        'AlertsPanel',
        'StateBanner',
      ],
    },
  });

describe('MatchControlView assignment actions', () => {
  beforeEach(() => {
    runtimeState.isAdmin = false;
    runtimeState.matches = [makeMatch()];
    runtimeState.registrations = [
      { id: 'reg-1', status: 'approved' },
      { id: 'reg-2', status: 'approved' },
    ];
    runtimeState.routeQuery = {};

    mockDeps.fetchTournament.mockReset().mockResolvedValue(undefined);
    mockDeps.subscribeTournament.mockReset();
    mockDeps.unsubscribeAll.mockReset();
    mockDeps.subscribeAllMatches.mockReset();
    mockDeps.unsubscribeMatches.mockReset();
    mockDeps.subscribeRegistrations.mockReset();
    mockDeps.subscribePlayers.mockReset();
    mockDeps.subscribeActivities.mockReset();
    mockDeps.unsubscribeActivities.mockReset();
    mockDeps.checkAndFixConsistency.mockReset();
    mockDeps.showToast.mockReset();
    mockDeps.openDialog.mockReset();
    mockDeps.closeDialog.mockReset();
    mockDeps.isDialogOpen.mockReset().mockReturnValue(false);
    mockDeps.routerPush.mockReset();
    mockDeps.routerReplace.mockReset();
  });

  it('does not allow non-admin assign-anyway path and shows blocker warning', () => {
    const wrapper = mountView();
    const vm = wrapper.vm as unknown as MatchControlAssignmentsVm;
    const match = makeMatch();

    vm.openAssignCourtDialog(match, { ignoreCheckInGate: true });

    expect(mockDeps.openDialog).not.toHaveBeenCalled();
    expect(mockDeps.showToast).toHaveBeenCalledWith('warning', 'Blocked: Players not checked-in');
  });

  it('opens scoring with the exact selected match when ids collide across categories', () => {
    const mixedMatch = makeMatch({
      id: 'm-dup',
      categoryId: 'cat-mixed',
      participant1Id: 'reg-mixed-1',
      participant2Id: 'reg-mixed-2',
    });
    const womensMatch = makeMatch({
      id: 'm-dup',
      categoryId: 'cat-womens',
      participant1Id: 'reg-womens-1',
      participant2Id: 'reg-womens-2',
      courtId: 'court-1',
      status: 'in_progress',
    });
    runtimeState.matches = [mixedMatch, womensMatch];

    const wrapper = mountView();
    const vm = wrapper.vm as unknown as MatchControlAssignmentsVm;

    // Score on a match in play opens the rally pad with its own category (CP-012, redesign PR 5b).
    vm.openScoreDialog(womensMatch);
    expect(mockDeps.routerPush).toHaveBeenCalledWith({
      name: 'scoring-interface',
      params: { tournamentId: 't1', matchId: 'm-dup' },
      query: { category: 'cat-womens' },
    });
    expect(mockDeps.openDialog).not.toHaveBeenCalled();

    // "Enter final score" keeps the dialog, on the exact match.
    vm.openManualScoreDialog(womensMatch);

    expect(vm.selectedMatch).toMatchObject({
      id: 'm-dup',
      categoryId: 'cat-womens',
      participant1Id: 'reg-womens-1',
      participant2Id: 'reg-womens-2',
      courtId: 'court-1',
      status: 'in_progress',
    });
    expect(mockDeps.openDialog).toHaveBeenCalledWith('score');
    expect(mockDeps.showToast).not.toHaveBeenCalledWith('error', 'Match not found');
  });

  it('allows admins to open assign-anyway dialog when check-in is the only blocker', () => {
    runtimeState.isAdmin = true;

    const wrapper = mountView();
    const vm = wrapper.vm as unknown as MatchControlAssignmentsVm;
    const match = makeMatch();

    vm.openAssignCourtDialog(match, { ignoreCheckInGate: true });

    expect(mockDeps.openDialog).toHaveBeenCalledWith('assignCourt');
    expect(mockDeps.showToast).not.toHaveBeenCalled();
  });

  it('surfaces mixed blocker reasons with check-in first for organizer queue messaging', () => {
    const wrapper = mountView();
    const vm = wrapper.vm as unknown as MatchControlAssignmentsVm;
    const match = makeMatch({
      scheduleStatus: 'draft',
      publishedAt: undefined,
    });

    expect(vm.getQueueBlockedReason(match)).toBe('Waiting for check-in • Needs a published time');
  });

  it('takes the category filter from the query', () => {
    runtimeState.routeQuery = { category: 'cat-1' };

    const wrapper = mountView();
    const vm = wrapper.vm as unknown as MatchControlAssignmentsVm;

    expect(vm.selectedCategory).toBe('cat-1');
  });
});
