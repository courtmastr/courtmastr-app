import { beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick, ref } from 'vue';
import { flushPromises, shallowMount } from '@vue/test-utils';
import ScoringInterfaceView from '@/features/scoring/views/ScoringInterfaceView.vue';
import type { Match, VolunteerSession } from '@/types';

// The phone layout reads the breakpoint (#244, #254); these tests mount without the Vuetify plugin.
vi.mock('vuetify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vuetify')>()),
  useDisplay: () => ({ xs: { value: false } }),
}));

const routeState = vi.hoisted(() => ({
  meta: {} as Record<string, unknown>,
  query: {} as Record<string, unknown>,
}));

const matchRef = ref<Match | null>(null);
// C-04: the scoring store's "credential refused" signal and whether this is a PIN device.
const sessionExpiredRef = ref(false);
const deviceState = { isVolunteerDevice: false };

const mockDeps = vi.hoisted(() => ({
  routerPush: vi.fn(),
  routerBack: vi.fn(),
  fetchTournament: vi.fn(),
  loadVolunteerTournament: vi.fn(),
  subscribeTournament: vi.fn(),
  unsubscribeTournament: vi.fn(),
  fetchMatch: vi.fn(),
  subscribeMatch: vi.fn(),
  clearCurrentMatch: vi.fn(),
  subscribeRegistrations: vi.fn(),
  subscribePlayers: vi.fn(),
  updateScore: vi.fn(),
  decrementScore: vi.fn(),
  completeCurrentGame: vi.fn(),
  logMatchCompleted: vi.fn(),
  logMatchStarted: vi.fn(),
  showToast: vi.fn(),
  hasValidSession: vi.fn(),
}));

const volunteerSession: VolunteerSession = {
  tournamentId: 't1',
  role: 'scorekeeper',
  sessionToken: 'signed-token',
  pinRevision: 1,
  expiresAtMs: Date.now() + 60_000,
};

const tournamentRef = ref({
  id: 't1',
  name: 'Spring Open',
  settings: {
    gamesPerMatch: 3,
    pointsToWin: 21,
    mustWinBy: 2,
    maxPoints: 30,
  },
});
const categoriesRef = ref<Array<Record<string, unknown>>>([{
  id: 'cat-1',
  name: 'Mixed Doubles',
  scoringOverrideEnabled: false,
  scoringConfig: null,
}]);
const courtsRef = ref([{ id: 'court-1', name: 'Court 1' }]);

const inProgressMatch: Match = {
  id: 'm1',
  tournamentId: 't1',
  categoryId: 'cat-1',
  round: 2,
  matchNumber: 4,
  bracketPosition: {
    bracket: 'winners',
    round: 2,
    position: 1,
  },
  participant1Id: 'reg-1',
  participant2Id: 'reg-2',
  status: 'in_progress',
  courtId: 'court-1',
  scores: [{
    gameNumber: 1,
    score1: 11,
    score2: 9,
    isComplete: false,
  }],
  createdAt: new Date(),
  updatedAt: new Date(),
};

// E8: commands moved out of the old store into per-resource stores; they share the mock above.
vi.mock('@/stores/scoring', async () => ({ useScoringStore: (await import('@/stores/matches')).useMatchStore }));

vi.mock('vue-router', () => ({
  useRoute: () => ({
    params: { tournamentId: 't1', matchId: 'm1' },
    meta: routeState.meta,
    query: routeState.query,
  }),
  useRouter: () => ({
    push: mockDeps.routerPush,
    back: mockDeps.routerBack,
  }),
}));

vi.mock('@/stores/matches', () => ({
  useMatchStore: () => ({
    get currentMatch() {
      return matchRef.value;
    },
    fetchMatch: mockDeps.fetchMatch,
    subscribeMatch: mockDeps.subscribeMatch,
    clearCurrentMatch: mockDeps.clearCurrentMatch,
    startMatch: vi.fn(),
    updateScore: mockDeps.updateScore,
    decrementScore: mockDeps.decrementScore,
    completeCurrentGame: mockDeps.completeCurrentGame,
    recordWalkover: vi.fn(),
    submitManualScores: vi.fn(),
    isTapInFlight: () => false,
    pendingCount: () => 0,
    resumeOutbox: vi.fn(),
    get sessionExpiredSignal() {
      return sessionExpiredRef.value;
    },
  }),
}));

vi.mock('@/stores/tournaments', () => ({
  useTournamentStore: () => ({
    get currentTournament() {
      return tournamentRef.value;
    },
    get courts() {
      return courtsRef.value;
    },
    get categories() {
      return categoriesRef.value;
    },
    fetchTournament: mockDeps.fetchTournament,
    loadVolunteerTournament: mockDeps.loadVolunteerTournament,
    subscribeTournament: mockDeps.subscribeTournament,
    unsubscribeAll: mockDeps.unsubscribeTournament,
  }),
}));

vi.mock('@/stores/registrations', () => ({
  useRegistrationStore: () => ({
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
    logMatchCompleted: mockDeps.logMatchCompleted,
    logMatchStarted: mockDeps.logMatchStarted,
  }),
}));

const authState = vi.hoisted(() => {
  const state = { isAdmin: false, isScorekeeper: false, isOrganizer: false, isAuthenticated: false, canManageTournament: (): boolean => state.isOrganizer };
  return state;
});

vi.mock('@/stores/auth', () => ({
  useAuthStore: () => authState,
}));

vi.mock('@/stores/volunteerAccess', () => ({
  useVolunteerAccessStore: () => ({
    currentSession: volunteerSession,
    hasValidSession: mockDeps.hasValidSession,
    get isVolunteerDevice() {
      return deviceState.isVolunteerDevice;
    },
  }),
}));

vi.mock('@/composables/useParticipantResolver', () => ({
  useParticipantResolver: () => ({
    getParticipantName: (registrationId?: string) => {
      if (registrationId === 'reg-1') return 'Player One';
      if (registrationId === 'reg-2') return 'Player Two';
      return 'TBD';
    },
  }),
}));

interface ScoringVm {
  canCorrectMatch: boolean;
  scoreEntryLocked: boolean;
  currentGameReadyToComplete: boolean;
  addPoint: (participant: 'participant1' | 'participant2') => Promise<void>;
  removePoint: (participant: 'participant1' | 'participant2') => Promise<void>;
  completeCurrentGame: () => Promise<void>;
  goBack: () => void;
}

const mountView = () => shallowMount(ScoringInterfaceView, {
  global: {
    stubs: [
      'v-container',
      'v-row',
      'v-col',
      'v-card',
      'v-card-text',
      'v-card-title',
      'v-btn',
      'v-icon',
      'v-chip',
      'v-spacer',
      'v-divider',
      'v-card-actions',
      'v-menu',
      'v-list',
      'v-list-item',
      'v-dialog',
      'v-alert',
      'v-progress-circular',
      'v-text-field',
      'score-correction-dialog',
    ],
  },
});

describe('ScoringInterfaceView volunteer mode', () => {
  beforeEach(() => {
    routeState.meta = {};
    routeState.query = { category: 'cat-1' };
    tournamentRef.value = {
      id: 't1',
      name: 'Spring Open',
      settings: {
        gamesPerMatch: 3,
        pointsToWin: 21,
        mustWinBy: 2,
        maxPoints: 30,
      },
    };
    categoriesRef.value = [{
      id: 'cat-1',
      name: 'Mixed Doubles',
      scoringOverrideEnabled: false,
      scoringConfig: null,
    }];
    courtsRef.value = [{ id: 'court-1', name: 'Court 1' }];
    matchRef.value = inProgressMatch;
    mockDeps.routerPush.mockReset();
    mockDeps.routerBack.mockReset();
    mockDeps.fetchTournament.mockReset().mockResolvedValue(undefined);
    mockDeps.loadVolunteerTournament.mockReset().mockResolvedValue(undefined);
    mockDeps.subscribeTournament.mockReset();
    mockDeps.unsubscribeTournament.mockReset();
    mockDeps.fetchMatch.mockReset().mockResolvedValue(undefined);
    mockDeps.subscribeMatch.mockReset();
    mockDeps.clearCurrentMatch.mockReset();
    mockDeps.subscribeRegistrations.mockReset();
    mockDeps.subscribePlayers.mockReset();
    mockDeps.updateScore.mockReset().mockResolvedValue(undefined);
    mockDeps.decrementScore.mockReset().mockResolvedValue(undefined);
    mockDeps.completeCurrentGame.mockReset().mockResolvedValue(undefined);
    mockDeps.logMatchCompleted.mockReset().mockResolvedValue(undefined);
    mockDeps.logMatchStarted.mockReset().mockResolvedValue(undefined);
    mockDeps.showToast.mockReset();
    mockDeps.hasValidSession.mockReset().mockReturnValue(false);
    sessionExpiredRef.value = false;
    deviceState.isVolunteerDevice = false;
    window.localStorage.clear();
  });

  it('asks for the PIN again only on a PIN device when the outbox credential is refused (C-04)', async () => {
    const staff = mountView();
    await flushPromises();
    sessionExpiredRef.value = true;
    await nextTick();
    // A staff device: the auth store ends the session and routes to sign-in instead.
    expect((staff.vm as unknown as { showRepinDialog: boolean }).showRepinDialog).toBe(false);
    staff.unmount();

    sessionExpiredRef.value = false;
    deviceState.isVolunteerDevice = true;
    mockDeps.hasValidSession.mockReturnValue(true);
    const volunteer = mountView();
    await flushPromises();
    sessionExpiredRef.value = true;
    await nextTick();
    expect((volunteer.vm as unknown as { showRepinDialog: boolean }).showRepinDialog).toBe(true);
  });

  it('loads the tournament through the volunteer session, not the staff API, when nobody is signed in', async () => {
    routeState.meta = { volunteerRole: 'scorekeeper' };
    routeState.query = {};
    mountView();
    await flushPromises();

    expect(mockDeps.loadVolunteerTournament).toHaveBeenCalledWith('t1', volunteerSession);
    expect(mockDeps.fetchTournament).not.toHaveBeenCalled();
    expect(mockDeps.subscribeTournament).not.toHaveBeenCalled();
    expect(mockDeps.fetchMatch).toHaveBeenCalled();
  });

  it('returns volunteer scorekeepers to the kiosk match list', () => {
    routeState.meta = {
      requiresVolunteerSession: true,
      volunteerRole: 'scorekeeper',
    };
    mockDeps.hasValidSession.mockReturnValue(true);

    const wrapper = mountView();
    const vm = wrapper.vm as unknown as ScoringVm;

    vm.goBack();

    expect(mockDeps.routerPush).toHaveBeenCalledWith({
      name: 'volunteer-scoring-kiosk',
      params: { tournamentId: 't1' },
    });
    expect(mockDeps.routerBack).not.toHaveBeenCalled();
  });

  it.each([
    ['an organizer or org admin', true, 'match-control'],
    ['a signed-in scorekeeper', false, 'match-list'],
  ])('returns %s to their own screen, not browser history (redesign PR 5b)', (_who, organizer, name) => {
    routeState.meta = { requiresAuth: true, requiresScorekeeper: true };
    mockDeps.hasValidSession.mockReturnValue(false);
    authState.isOrganizer = organizer;
    mockDeps.routerPush.mockClear();

    const vm = mountView().vm as unknown as ScoringVm;
    vm.goBack();

    expect(mockDeps.routerPush).toHaveBeenCalledWith({ name, params: { tournamentId: 't1' } });
    expect(mockDeps.routerBack).not.toHaveBeenCalled();
    authState.isOrganizer = false;
  });

  it('#301: a shared PIN cannot correct completed matches; an organizer can', () => {
    routeState.meta = {
      requiresVolunteerSession: true,
      volunteerRole: 'scorekeeper',
    };
    mockDeps.hasValidSession.mockReturnValue(true);
    matchRef.value = {
      ...inProgressMatch,
      status: 'completed',
      winnerId: 'reg-1',
      scores: [{
        gameNumber: 1,
        score1: 21,
        score2: 18,
        winnerId: 'reg-1',
        isComplete: true,
      }, {
        gameNumber: 2,
        score1: 21,
        score2: 17,
        winnerId: 'reg-1',
        isComplete: true,
      }],
    };

    const wrapper = mountView();
    const vm = wrapper.vm as unknown as ScoringVm;

    expect(vm.canCorrectMatch).toBe(false);
    wrapper.unmount();

    routeState.meta = {};
    authState.isOrganizer = true;
    const organizer = mountView();
    expect((organizer.vm as unknown as ScoringVm).canCorrectMatch).toBe(true);
    authState.isOrganizer = false;
  });

  it('#301: scorer pages never load the roster for scorekeepers or PIN volunteers', async () => {
    mountView();
    await flushPromises();
    expect(mockDeps.subscribeRegistrations).not.toHaveBeenCalled();
    expect(mockDeps.subscribePlayers).not.toHaveBeenCalled();
  });

  it('locks point entry at game point and requires explicit complete-game action', async () => {
    matchRef.value = {
      ...inProgressMatch,
      scores: [{
        gameNumber: 1,
        score1: 21,
        score2: 19,
        isComplete: false,
      }],
    };

    const wrapper = mountView();
    const vm = wrapper.vm as unknown as ScoringVm;

    expect(vm.scoreEntryLocked).toBe(true);
    expect(vm.currentGameReadyToComplete).toBe(true);

    await vm.addPoint('participant1');
    expect(mockDeps.updateScore).not.toHaveBeenCalled();

    await vm.removePoint('participant1');
    expect(mockDeps.decrementScore).toHaveBeenCalledTimes(1);

    await vm.completeCurrentGame();
    expect(mockDeps.completeCurrentGame).toHaveBeenCalledTimes(1);
  });

  it('reacts to category override updates and allows game completion at the new target', async () => {
    matchRef.value = {
      ...inProgressMatch,
      scores: [{
        gameNumber: 1,
        score1: 15,
        score2: 13,
        isComplete: false,
      }],
    };

    const wrapper = mountView();
    const vm = wrapper.vm as unknown as ScoringVm;

    expect(vm.currentGameReadyToComplete).toBe(false);
    expect(vm.scoreEntryLocked).toBe(false);

    categoriesRef.value = [{
      id: 'cat-1',
      name: 'Mixed Doubles',
      scoringOverrideEnabled: true,
      scoringConfig: {
        gamesPerMatch: 3,
        pointsToWin: 15,
        mustWinBy: 2,
        maxPoints: null,
      },
    }];
    await nextTick();

    expect(vm.currentGameReadyToComplete).toBe(true);
    expect(vm.scoreEntryLocked).toBe(true);

    await vm.completeCurrentGame();
    expect(mockDeps.completeCurrentGame).toHaveBeenCalledTimes(1);
  });

  describe('score pad (#279, #280)', () => {
    interface PadVm extends ScoringVm {
      undoLastPoint: () => Promise<void>;
      undoTarget: string | null;
      confirmLabel: string;
      gameWonMessage: string;
      endMatchSummary: string;
      showEndMatchDialog: boolean;
      startReady: boolean;
      firstServer: string | null;
      serve: { servingSide: string; court: string } | null;
      cues: { text: string }[];
    }
    const game = (gameNumber: number, score1: number, score2: number, isComplete = false, winnerId?: string) => ({ gameNumber, score1, score2, isComplete, ...(winnerId ? { winnerId } : {}) });

    it('at 30-29 "Undo last point" removes the last rally and no confirm shows afterwards', async () => {
      matchRef.value = { ...inProgressMatch, scores: [game(1, 29, 29)] };
      const vm = mountView().vm as unknown as PadVm;
      await vm.addPoint('participant1');
      matchRef.value = { ...inProgressMatch, scores: [game(1, 30, 29)] };
      await nextTick();
      expect(vm.currentGameReadyToComplete).toBe(true);
      expect(vm.gameWonMessage).toBe('Game 1 to Player One, 30-29. Confirm to continue.');
      expect(vm.undoTarget).toBe('participant1');
      await vm.undoLastPoint();
      expect(mockDeps.decrementScore).toHaveBeenCalledWith('t1', 'm1', 'participant1', 'cat-1', undefined);
      matchRef.value = { ...inProgressMatch, scores: [game(1, 29, 29)] };
      await nextTick();
      expect(vm.currentGameReadyToComplete).toBe(false);
    });

    it('asks which side to undo when the rally order is unknown', () => {
      matchRef.value = { ...inProgressMatch, scores: [game(1, 5, 3)] };
      const vm = mountView().vm as unknown as PadVm;
      expect(vm.undoTarget).toBe('ask');
    });

    it('the deciding game is confirmed only through the "End the match?" dialog', async () => {
      matchRef.value = { ...inProgressMatch, scores: [game(1, 21, 15, true, 'reg-1'), game(2, 21, 19)] };
      const vm = mountView().vm as unknown as PadVm;
      expect(vm.confirmLabel).toBe('Confirm game and end match');
      await vm.completeCurrentGame();
      expect(vm.showEndMatchDialog).toBe(true);
      expect(mockDeps.completeCurrentGame).not.toHaveBeenCalled();
    });

    it('R-09: "End the match?" reads the scores from the winner', () => {
      matchRef.value = { ...inProgressMatch, scores: [game(1, 15, 21, true, 'reg-2'), game(2, 19, 21)] };
      const vm = mountView().vm as unknown as PadVm;
      expect(vm.endMatchSummary).toContain('wins 2-0, 21-15, 21-19.');
    });

    it('labels a non-deciding game "Confirm game n"', () => {
      matchRef.value = { ...inProgressMatch, scores: [game(1, 21, 19)] };
      const vm = mountView().vm as unknown as PadVm;
      expect(vm.confirmLabel).toBe('Confirm game 1');
    });

    it('needs the first server before Start, then shows who serves from which court', async () => {
      matchRef.value = { ...inProgressMatch, status: 'ready', scores: [] };
      const vm = mountView().vm as unknown as PadVm;
      expect(vm.startReady).toBe(false);
      vm.firstServer = 'participant2';
      await nextTick();
      expect(vm.startReady).toBe(true);
      categoriesRef.value = [{ id: 'cat-1', name: "Men's Singles", type: 'singles', scoringOverrideEnabled: false, scoringConfig: null }];
      await nextTick();
      vm.firstServer = 'participant1';
      await nextTick();
      vm.firstServer = 'participant2';
      await nextTick();
      expect(vm.startReady).toBe(true);
    });

    it('follows the rally winner for the serve and shows game point', async () => {
      categoriesRef.value = [{ id: 'cat-1', name: "Men's Singles", type: 'singles', scoringOverrideEnabled: false, scoringConfig: null }];
      window.localStorage.setItem('courtmastr:rally-log:m1', JSON.stringify({ games: { 1: { anchor: { score1: 0, score2: 0, server: 'participant1', serverPlayer: 0 }, rallies: ['participant1', 'participant2', 'participant2'] } }, swapped: false }));
      matchRef.value = { ...inProgressMatch, scores: [game(1, 1, 2)] };
      const vm = mountView().vm as unknown as PadVm;
      expect(vm.serve).toMatchObject({ servingSide: 'participant2', court: 'right' });
      matchRef.value = { ...inProgressMatch, scores: [game(1, 20, 15)] };
      await nextTick();
      expect(vm.cues.map((c) => c.text)).toEqual(['Game point, Player One']);
    });
  });
});
