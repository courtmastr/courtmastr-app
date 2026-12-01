import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick as vueNextTick, reactive } from 'vue';
import { shallowMount, type VueWrapper } from '@vue/test-utils';
import type { Match } from '@/types';
import MatchControlView from '@/features/tournaments/views/MatchControlView.vue';

// The phone layout reads the breakpoint; these tests mount without the Vuetify plugin.
vi.mock('vuetify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vuetify')>()),
  useDisplay: () => ({ xs: { value: false } }),
}));

// The auto-assign watcher awaits the court board before assigning: let pending promises settle after each tick.
const nextTick = async (): Promise<void> => {
  await vueNextTick();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

const runtimeState = reactive({
  matches: [] as Match[],
  registrations: [] as Array<{ id: string; status?: string; isCheckedIn?: boolean }>,
  courts: [] as Array<{ id: string; name: string; status: string }>,
  routeQuery: {} as Record<string, unknown>,
  heldMatchIds: [] as string[],
});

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
  logActivity: vi.fn(),
  assignCourt: vi.fn(),
  fetchCourtBoard: vi.fn(),
  routerPush: vi.fn(),
  routerReplace: vi.fn(),
  openDialog: vi.fn(),
  closeDialog: vi.fn(),
  isDialogOpen: vi.fn(() => false),
  updateTournament: vi.fn(),
  unassignMatchCourt: vi.fn(),
  unscheduleMatch: vi.fn(),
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
        autoAssignEnabled: true,
        autoAssignDueWindowMinutes: 10,
        autoAssignHeldMatchIds: runtimeState.heldMatchIds,
      },
    },
    categories: [
      {
        id: 'cat-1',
        tournamentId: 't1',
        name: "Men's Singles",
      },
    ],
    courts: runtimeState.courts,
    fetchTournament: mockDeps.fetchTournament,
    subscribeTournament: mockDeps.subscribeTournament,
    unsubscribeAll: mockDeps.unsubscribeAll,
    updateTournament: mockDeps.updateTournament,
    releaseCourtManual: vi.fn(),
  }),
}));

vi.mock('@/stores/matches', () => ({
  useMatchStore: () => ({
    matches: runtimeState.matches,
    fetchMatches: vi.fn().mockResolvedValue(undefined),
    subscribeAllMatches: mockDeps.subscribeAllMatches,
    unsubscribeAll: mockDeps.unsubscribeMatches,
    checkAndFixConsistency: mockDeps.checkAndFixConsistency,
    saveManualPlannedTime: vi.fn(),
    publishMatchSchedule: vi.fn(),
    assignCourt: mockDeps.assignCourt,
    assignMatchToCourt: mockDeps.assignCourt,
    fetchCourtBoard: mockDeps.fetchCourtBoard,
    unscheduleMatch: mockDeps.unscheduleMatch,
    unassignMatchCourt: mockDeps.unassignMatchCourt,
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
    logActivity: mockDeps.logActivity,
  }),
}));

vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({
    isAdmin: true,
    currentUser: {
      id: 'admin-1',
      role: 'admin',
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
  status: 'scheduled',
  plannedStartAt: new Date(Date.now() + 5 * 60_000),
  scheduleStatus: 'draft',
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
        'AutoScheduleDialog',
        'CourtGrid',
        'ReadyQueue',
        'AlertsPanel',
        'StateBanner',
      ],
    },
  });

let activeWrapper: VueWrapper | null = null;

interface MatchControlAutoAssignVm {
  recentAutoAssignDecision: {
    title: string;
    message: string;
    severity: 'info' | 'warning';
  } | null;
  autoAssignEnabled: boolean;
  toggleAutoAssign: (enabled: boolean) => Promise<void>;
  releaseCourt: (courtId: string) => Promise<void>;
  confirmReleaseCourt: () => Promise<void>;
  getStatusText: (match: Pick<Match, 'status' | 'outcome'>) => string;
  getScoreLine: (match: Pick<Match, 'scores' | 'outcome'>) => string;
  publishDraftCount: number;
  unpublishedPendingMatches: Match[];
}

describe('MatchControlView auto-assign reactivity', () => {
  afterEach(() => {
    activeWrapper?.unmount();
    activeWrapper = null;
  });

  beforeEach(() => {
    runtimeState.matches.splice(0, runtimeState.matches.length, makeMatch());
    runtimeState.registrations.splice(
      0,
      runtimeState.registrations.length,
      { id: 'reg-1', status: 'approved' },
      { id: 'reg-2', status: 'approved' },
    );
    runtimeState.courts.splice(
      0,
      runtimeState.courts.length,
      { id: 'court-1', name: 'Court 1', status: 'available' },
    );
    runtimeState.routeQuery = {};
    runtimeState.heldMatchIds.splice(0, runtimeState.heldMatchIds.length);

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
    mockDeps.logActivity.mockReset();
    mockDeps.assignCourt.mockReset().mockResolvedValue(undefined);
    // The server's court board: every match waits with no blocker unless a test says otherwise.
    mockDeps.fetchCourtBoard.mockReset().mockImplementation(async () => ({ courts: [], waiting: runtimeState.matches.map((m) => ({ match: { id: m.id }, blockers: [] })) }));
    mockDeps.openDialog.mockReset();
    mockDeps.closeDialog.mockReset();
    mockDeps.isDialogOpen.mockReset().mockReturnValue(false);
    mockDeps.routerPush.mockReset();
    mockDeps.routerReplace.mockReset();
    mockDeps.updateTournament.mockReset().mockResolvedValue(undefined);
    mockDeps.unassignMatchCourt.mockReset().mockResolvedValue(undefined);
    mockDeps.unscheduleMatch.mockReset().mockResolvedValue(undefined);
  });

  it('R-08: the publish confirm counts every draft match the publish times, not only the waiting ones', async () => {
    runtimeState.matches.splice(
      0,
      runtimeState.matches.length,
      makeMatch(),
      makeMatch({ id: 'match-2', round: 2, participant1Id: undefined, participant2Id: undefined }),
    );
    activeWrapper = mountView();
    const vm = activeWrapper.vm as unknown as MatchControlAutoAssignVm;
    await nextTick();
    expect(vm.unpublishedPendingMatches.map((m) => m.id)).toEqual(['match-1']);
    expect(vm.publishDraftCount).toBe(2);
  });

  it('Item 5: a retirement reads "retired" with "ret." after the score, never "walkover"', () => {
    activeWrapper = mountView();
    const vm = activeWrapper.vm as unknown as MatchControlAutoAssignVm;
    const scores = [
      { gameNumber: 1, score1: 21, score2: 3, isComplete: true },
      { gameNumber: 2, score1: 9, score2: 11, isComplete: false },
    ];
    expect(vm.getStatusText({ status: 'walkover', outcome: 'retired' })).toBe('retired');
    expect(vm.getStatusText({ status: 'walkover', outcome: 'walkover' })).toBe('walkover');
    expect(vm.getStatusText({ status: 'in_progress' })).toBe('in progress');
    expect(vm.getScoreLine({ scores, outcome: 'retired' })).toBe('21-3, 9-11 ret.');
    expect(vm.getScoreLine({ scores })).toBe('21-3, 9-11');
  });

  it('R-04: releasing a court with hold keeps the published time (unassigns, never unschedules)', async () => {
    runtimeState.matches[0].scheduleStatus = 'published';
    runtimeState.matches[0].publishedAt = new Date();
    runtimeState.matches[0].status = 'ready';
    runtimeState.matches[0].courtId = 'court-1';
    activeWrapper = mountView();
    const vm = activeWrapper.vm as unknown as MatchControlAutoAssignVm;
    await nextTick();
    await vm.releaseCourt('court-1');
    await vm.confirmReleaseCourt();

    expect(mockDeps.updateTournament).toHaveBeenCalledWith('t1', {
      settings: expect.objectContaining({ autoAssignHeldMatchIds: ['match-1'] }),
    });
    expect(mockDeps.unassignMatchCourt).toHaveBeenCalledWith('t1', 'match-1');
    expect(mockDeps.unscheduleMatch).not.toHaveBeenCalled();
    expect(mockDeps.showToast).toHaveBeenCalledWith('success', expect.stringContaining('is on hold'));
  });

  it('auto-assigns once a scheduled match becomes published and both players check in', async () => {
    activeWrapper = mountView();

    await nextTick();
    expect(mockDeps.assignCourt).not.toHaveBeenCalled();

    runtimeState.matches[0].scheduleStatus = 'published';
    runtimeState.matches[0].publishedAt = new Date();
    await nextTick();
    expect(mockDeps.assignCourt).not.toHaveBeenCalled();

    runtimeState.registrations[0].status = 'checked_in';
    runtimeState.registrations[1].status = 'checked_in';
    await nextTick();
    await nextTick();

    expect(mockDeps.assignCourt).toHaveBeenCalledTimes(1);
    expect(mockDeps.assignCourt).toHaveBeenCalledWith(
      't1',
      'match-1',
      'court-1',
      'cat-1',
      undefined,
      { quietConflicts: true }
    );
    expect(mockDeps.showToast).toHaveBeenCalledWith('success', 'Auto-assigned to Court 1');
  });

  it('waits for the floor repair before auto-assigning (players of a legacy live match get their claims first)', async () => {
    let finishRepair: () => void = () => {};
    mockDeps.checkAndFixConsistency.mockImplementation(() => new Promise<null>((resolve) => { finishRepair = () => resolve(null); }));
    runtimeState.matches[0].scheduleStatus = 'published';
    runtimeState.matches[0].publishedAt = new Date();
    runtimeState.registrations[0].status = 'checked_in';
    runtimeState.registrations[1].status = 'checked_in';
    activeWrapper = mountView();
    await nextTick();
    await nextTick();
    expect(mockDeps.checkAndFixConsistency).toHaveBeenCalledWith('t1');
    expect(mockDeps.assignCourt).not.toHaveBeenCalled();

    finishRepair();
    await nextTick();
    await nextTick();
    expect(mockDeps.assignCourt).toHaveBeenCalledTimes(1);
  });

  it('does not auto-assign a match the organizer put on hold (T-18)', async () => {
    runtimeState.heldMatchIds.push('match-1');
    runtimeState.matches[0].scheduleStatus = 'published';
    runtimeState.matches[0].publishedAt = new Date();
    runtimeState.registrations[0].status = 'checked_in';
    runtimeState.registrations[1].status = 'checked_in';

    activeWrapper = mountView();
    await nextTick();
    await nextTick();

    expect(mockDeps.assignCourt).not.toHaveBeenCalled();
  });

  it('sends one assignment request per match while the first one is in flight (T-18)', async () => {
    let finish: () => void = () => undefined;
    mockDeps.assignCourt.mockReset().mockImplementation(
      () => new Promise<void>((resolve) => { finish = resolve; })
    );
    runtimeState.matches[0].scheduleStatus = 'published';
    runtimeState.matches[0].publishedAt = new Date();
    runtimeState.registrations[0].status = 'checked_in';
    runtimeState.registrations[1].status = 'checked_in';

    activeWrapper = mountView();
    await nextTick();
    // More reactive changes arrive while the request is pending (what happens on page load).
    runtimeState.courts.push({ id: 'court-2', name: 'Court 2', status: 'available' });
    await nextTick();
    runtimeState.registrations.push({ id: 'reg-3', status: 'approved' });
    await nextTick();

    expect(mockDeps.assignCourt).toHaveBeenCalledTimes(1);
    finish();
  });

  it('does not auto-assign a match the server court board lists with a blocker (slice 2a)', async () => {
    mockDeps.fetchCourtBoard.mockReset().mockResolvedValue({ courts: [], waiting: [{ match: { id: 'match-1' }, blockers: [{ code: 'PLAYER_BUSY', soft: false }] }] });
    runtimeState.matches[0].scheduleStatus = 'published';
    runtimeState.matches[0].publishedAt = new Date();
    runtimeState.registrations[0].status = 'checked_in';
    runtimeState.registrations[1].status = 'checked_in';
    activeWrapper = mountView();
    await nextTick();
    await nextTick();
    expect(mockDeps.fetchCourtBoard).toHaveBeenCalled();
    expect(mockDeps.assignCourt).not.toHaveBeenCalled();
  });

  it('treats a lost race (409) as a normal skip: no error toast', async () => {
    const { ApiError } = await import('@/services/api');
    mockDeps.assignCourt.mockReset().mockRejectedValue(new ApiError(409, { status: 409, code: 'COURT_BUSY', title: 'Conflict', type: 'about:blank' }));
    runtimeState.matches[0].scheduleStatus = 'published';
    runtimeState.matches[0].publishedAt = new Date();
    runtimeState.registrations[0].status = 'checked_in';
    runtimeState.registrations[1].status = 'checked_in';
    activeWrapper = mountView();
    await nextTick();
    await nextTick();
    expect(mockDeps.assignCourt).toHaveBeenCalledTimes(1);
    expect(mockDeps.showToast).not.toHaveBeenCalledWith('error', expect.anything());
    expect(mockDeps.showToast).not.toHaveBeenCalledWith('success', expect.anything());
  });

  it('skips blocked due matches and auto-assigns the next eligible due match with a warning', async () => {
    runtimeState.matches.splice(
      0,
      runtimeState.matches.length,
      makeMatch({
        id: 'match-blocked',
        scheduleStatus: 'draft',
        publishedAt: undefined,
        plannedStartAt: new Date(Date.now() + 1 * 60_000),
      }),
      makeMatch({
        id: 'match-eligible',
        participant1Id: 'reg-3',
        participant2Id: 'reg-4',
        scheduleStatus: 'draft',
        publishedAt: undefined,
        plannedStartAt: new Date(Date.now() + 2 * 60_000),
      }),
    );
    runtimeState.registrations.splice(
      0,
      runtimeState.registrations.length,
      { id: 'reg-1', status: 'checked_in' },
      { id: 'reg-2', status: 'checked_in' },
      { id: 'reg-3', status: 'checked_in' },
      { id: 'reg-4', status: 'checked_in' },
    );

    activeWrapper = mountView();
    const vm = activeWrapper.vm as unknown as MatchControlAutoAssignVm;

    await nextTick();
    runtimeState.matches[1].scheduleStatus = 'published';
    runtimeState.matches[1].publishedAt = new Date();
    await nextTick();
    await nextTick();

    expect(mockDeps.assignCourt).toHaveBeenCalledWith(
      't1',
      'match-eligible',
      'court-1',
      'cat-1',
      undefined,
      { quietConflicts: true }
    );
    expect(mockDeps.showToast).toHaveBeenCalledWith(
      'warning',
      expect.stringContaining('Skipped')
    );
    expect(mockDeps.showToast).toHaveBeenCalledWith(
      'warning',
      expect.stringContaining('Needs a published time')
    );
    expect(mockDeps.showToast).toHaveBeenCalledWith(
      'warning',
      expect.stringContaining('Auto-assigned')
    );
    // The server writes the court_assigned activity with the assignment (SEC-12); the view logs nothing.
    expect(mockDeps.logActivity).not.toHaveBeenCalled();
    expect(vm.recentAutoAssignDecision).toEqual({
      title: 'Auto-assign skipped blocked match',
      message: expect.stringContaining('Skipped'),
      severity: 'warning',
    });
  });

  it('skips partially checked-in and absent doubles teams until a fully checked-in match is due', async () => {
    runtimeState.matches.splice(
      0,
      runtimeState.matches.length,
      makeMatch({
        id: 'match-partial',
        participant1Id: 'reg-partial',
        participant2Id: 'reg-ready-1',
        scheduleStatus: 'published',
        publishedAt: new Date(),
        plannedStartAt: new Date(Date.now() + 1 * 60_000),
      }),
      makeMatch({
        id: 'match-absent',
        participant1Id: 'reg-absent',
        participant2Id: 'reg-ready-2',
        scheduleStatus: 'published',
        publishedAt: new Date(),
        plannedStartAt: new Date(Date.now() + 2 * 60_000),
      }),
      makeMatch({
        id: 'match-eligible',
        participant1Id: 'reg-ready-3',
        participant2Id: 'reg-ready-4',
        scheduleStatus: 'published',
        publishedAt: new Date(),
        plannedStartAt: new Date(Date.now() + 3 * 60_000),
      }),
    );
    runtimeState.registrations.splice(
      0,
      runtimeState.registrations.length,
      { id: 'reg-partial', status: 'approved' },
      { id: 'reg-ready-1', status: 'checked_in' },
      { id: 'reg-absent', status: 'approved' },
      { id: 'reg-ready-2', status: 'checked_in' },
      { id: 'reg-ready-3', status: 'checked_in' },
      { id: 'reg-ready-4', status: 'checked_in' },
    );

    activeWrapper = mountView();

    await nextTick();
    await nextTick();

    expect(mockDeps.assignCourt).toHaveBeenCalledTimes(1);
    expect(mockDeps.assignCourt).toHaveBeenCalledWith(
      't1',
      'match-eligible',
      'court-1',
      'cat-1',
      undefined,
      { quietConflicts: true }
    );
    expect(mockDeps.showToast).toHaveBeenCalledWith(
      'warning',
      expect.stringContaining('Waiting for check-in')
    );
    expect(mockDeps.showToast).toHaveBeenCalledWith('success', 'Auto-assigned to Court 1');
  });

  it('puts the auto-assign switch back when saving the setting fails (#150)', async () => {
    mockDeps.updateTournament.mockRejectedValue(new Error('offline'));
    activeWrapper = mountView();
    const vm = activeWrapper.vm as unknown as MatchControlAutoAssignVm;
    await nextTick();
    expect(vm.autoAssignEnabled).toBe(true);

    // Resolves: the rejection is handled inside the handler, not left unhandled.
    await expect(vm.toggleAutoAssign(false)).resolves.toBeUndefined();

    expect(mockDeps.updateTournament).toHaveBeenCalledWith('t1', {
      settings: expect.objectContaining({ autoAssignEnabled: false, matchDurationMinutes: 25 }),
    });
    expect(vm.autoAssignEnabled).toBe(true);
    // The store toasts the failure; the view adds no second toast.
    expect(mockDeps.showToast).not.toHaveBeenCalledWith('error', expect.anything());
  });
});
