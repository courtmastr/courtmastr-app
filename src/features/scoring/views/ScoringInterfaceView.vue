<script setup lang="ts">
// The web score pad (#279, #280, #281, #301). Rally rules, serving, game and match point and the interval all come
// from @courtmastr/domain, the same code the mobile pad and the API use. The pad keeps a per-device rally log so it
// can show who serves from which court and undo the last rally whichever side won it.
import { ref, computed, onMounted, onUnmounted, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useDisplay } from 'vuetify';
import { useMatchStore, VolunteerSessionExpiredError } from '@/stores/matches';
import { useRegistrationStore } from '@/stores/registrations';
import { useTournamentStore } from '@/stores/tournaments';
import { useNotificationStore } from '@/stores/notifications';
import { useAuthStore } from '@/stores/auth';
import { useVolunteerAccessStore } from '@/stores/volunteerAccess';
import { useScoringStore } from '@/stores/scoring';
import { useParticipantResolver } from '@/composables/useParticipantResolver';
import { useTournamentBranding } from '@/composables/useTournamentBranding';
import { useRallyLog } from '@/composables/useRallyLog';
import TournamentBrandMark from '@/components/common/TournamentBrandMark.vue';
import {
  determineWinner,
  formatResultLine,
  formatScoreLine,
  isDecidingGame,
  nextGameAnchor,
  pointCues,
  reachedInterval,
  reconcileRallies,
  resolveMatchScoringConfig,
  serveState,
  validateCompletedGameScore,
  type EarlyEndOutcome,
  type PartnerIndex,
  type RallySide,
  type ServeAnchor,
} from '@courtmastr/domain';
import ScoreCorrectionDialog from '../components/ScoreCorrectionDialog.vue';
import ManualScoreDialog from '@/features/tournaments/dialogs/ManualScoreDialog.vue';
import WalkoverDialog from '@/features/tournaments/components/WalkoverDialog.vue';
import { matchStatusLabel } from '@/constants/statusLabels';
import { scoringReturnRoute } from '@/features/scoring/utils/scoreEntry';

const route = useRoute();
const router = useRouter();
const matchStore = useMatchStore();
const scoringStore = useScoringStore();
const registrationStore = useRegistrationStore();
const tournamentStore = useTournamentStore();
const notificationStore = useNotificationStore();
const authStore = useAuthStore();
const volunteerAccessStore = useVolunteerAccessStore();
const { getParticipantName } = useParticipantResolver();
// Under 600 px the score buttons own the screen (#244): a two-line header, no summary cards.
const { xs: isPhone } = useDisplay();

const tournamentId = computed(() => route.params.tournamentId as string);
const matchId = computed(() => route.params.matchId as string);
const match = computed(() => matchStore.currentMatch);
const tournament = computed(() => tournamentStore.currentTournament);
const { tournamentLogoUrl } = useTournamentBranding(tournament);
const rallyLog = useRallyLog(matchId);
const loading = ref(false);
const pageError = ref<string | null>(null);
const initialized = ref(false);
const isVolunteerScorekeeperMode = computed(() => (
  route.meta.volunteerRole === 'scorekeeper' &&
  volunteerAccessStore.hasValidSession(tournamentId.value, 'scorekeeper')
));
// A shared PIN scores rally by rally only (PD-7): no corrections, manual entry, walkover or retirement.
const isPinScorer = computed(() => isVolunteerScorekeeperMode.value || (volunteerAccessStore.isVolunteerDevice && !authStore.isAuthenticated));

const showManualScoreDialog = ref(false);
const showEndEarlyDialog = ref(false);
const showCorrectionDialog = ref(false);
const showEndMatchDialog = ref(false);
const showChangeEndsDialog = ref(false);
const changeEndsLeader = ref('');
const snackbar = ref({ show: false, text: '' });

// Re-PIN dialog: shown when the scorekeeper session expires mid-match
const showRepinDialog = ref(false);
const repinValue = ref('');
const repinSubmitting = ref(false);
const repinError = ref<string | null>(null);

async function submitRepin(): Promise<void> {
  if (!repinValue.value.trim()) return;
  repinSubmitting.value = true;
  repinError.value = null;
  try {
    await volunteerAccessStore.requestSession({
      tournamentId: tournamentId.value,
      role: 'scorekeeper',
      pin: repinValue.value.trim(),
    });
    scoringStore.resumeOutbox();
    showRepinDialog.value = false;
    repinValue.value = '';
    notificationStore.showToast('success', 'Session renewed. Points saved on this device are syncing now.');
  } catch (err) {
    repinError.value = err instanceof Error ? err.message : 'Invalid PIN';
  } finally {
    repinSubmitting.value = false;
  }
}

// Returns true if the session is valid (or if not in volunteer mode).
// If expired, opens the re-PIN dialog and returns false — caller must abort.
function checkSessionOrPrompt(): boolean {
  if (
    volunteerAccessStore.isVolunteerDevice &&
    !volunteerAccessStore.hasValidSession(tournamentId.value, 'scorekeeper')
  ) {
    showRepinDialog.value = true;
    return false;
  }
  return true;
}

function handleScoringError(error: unknown, fallbackMessage: string): void {
  if (error instanceof VolunteerSessionExpiredError) {
    // Queued points stay in the outbox and replay after the PIN is re-entered.
    showRepinDialog.value = true;
    return;
  }
  console.error(`${fallbackMessage}:`, error);
  notificationStore.showToast('error', error instanceof Error ? error.message : fallbackMessage);
}

// Watch for server-side PIN rotation rejection surfaced via sessionExpiredSignal. Only PIN devices re-enter a PIN;
// a refused staff token ends the session in the auth store, which routes to sign-in (C-04).
watch(() => scoringStore.sessionExpiredSignal, (fired) => {
  if (fired && volunteerAccessStore.isVolunteerDevice) showRepinDialog.value = true;
});

// Corrections of finished matches stay with organizers and club admins (PD-7); the API allows no one else.
const canCorrectMatch = computed(() => authStore.isOrganizer === true && !isPinScorer.value);
const canUseManualEntry = computed(() => !isPinScorer.value);
const canEndEarly = computed(() => !isPinScorer.value);

// The match response carries the names for every role (#241, #245); the roster lookup is the fallback.
const participant1Name = computed(() => {
  if (!match.value?.participant1Id) return 'TBD';
  return match.value.participant1Name || getParticipantName(match.value.participant1Id);
});

const participant2Name = computed(() => {
  if (!match.value?.participant2Id) return 'TBD';
  return match.value.participant2Name || getParticipantName(match.value.participant2Id);
});
const sideName = (side: RallySide): string => (side === 'participant1' ? participant1Name.value : participant2Name.value);
const sideId = (side: RallySide): string => (side === 'participant1' ? match.value?.participant1Id : match.value?.participant2Id) ?? side;
const sideOf = (registrationId: string | undefined): RallySide => (registrationId === match.value?.participant1Id ? 'participant1' : 'participant2');

const currentCategory = computed(() => {
  const currentCategoryId = match.value?.categoryId ?? (route.query.category as string | undefined);
  if (!currentCategoryId) return undefined;
  return tournamentStore.categories.find((category) => category.id === currentCategoryId);
});

// Doubles: the category says so; without it, two names joined by " / " do.
const isDoubles = computed(() => {
  const type = currentCategory.value?.type;
  if (type) return type !== 'singles';
  return participant1Name.value.includes(' / ') && participant2Name.value.includes(' / ');
});
const partnersOf = (side: RallySide): [string, string] => {
  const parts = sideName(side).split(/\s+\/\s+/);
  return parts.length === 2 ? [parts[0], parts[1]] : ['First player', 'Second player'];
};
/** "Alex Lee" -> "A. Lee" for the serving chip. */
const shortName = (name: string): string => {
  const parts = name.trim().split(/\s+/);
  return parts.length > 1 ? `${parts[0][0]}. ${parts.slice(1).join(' ')}` : name;
};

// Current game
const currentGame = computed(() => {
  if (!match.value?.scores || match.value.scores.length === 0) return null;
  return match.value.scores[match.value.scores.length - 1];
});

const scoringConfig = computed(() => resolveMatchScoringConfig(
  tournament.value?.settings,
  currentCategory.value,
  match.value?.stageId
));
const currentGameReadyToComplete = computed(() => {
  if (!currentGame.value || currentGame.value.isComplete) return false;

  const validation = validateCompletedGameScore(
    currentGame.value.score1,
    currentGame.value.score2,
    scoringConfig.value
  );
  return validation.isValid;
});

const scoreEntryLocked = computed(() => currentGameReadyToComplete.value);

// Offline outbox (ADR-001 4.6): taps saved on this device that the server has not confirmed yet.
const pendingPoints = computed(() => scoringStore.pendingCount(matchId.value));
const tapBusy = (side: RallySide, delta: 1 | -1): boolean => scoringStore.isTapInFlight(matchId.value, side, delta);
const completeBlockedReason = computed(() =>
  pendingPoints.value > 0 ? `${pendingPoints.value} point${pendingPoints.value === 1 ? '' : 's'} still syncing; complete the game once they are saved.` : null,
);

// Game scores summary
const gamesWon = computed(() => {
  if (!match.value?.scores) return { p1: 0, p2: 0 };
  let p1 = 0;
  let p2 = 0;
  for (const game of match.value.scores) {
    if (!game.isComplete) continue;
    if (game.winnerId === match.value.participant1Id) p1++;
    else if (game.winnerId === match.value.participant2Id) p2++;
  }
  return { p1, p2 };
});

const isMatchComplete = computed(() => match.value?.status === 'completed' || match.value?.status === 'walkover');
const isRetired = computed(() => match.value?.status === 'walkover' && match.value.outcome === 'retired');
const statusLabel = computed(() => (isRetired.value ? 'Retired' : matchStatusLabel(match.value?.status)));
const finalResultLine = computed(() => {
  if (!match.value) return '';
  const outcome = match.value.status === 'walkover' ? (match.value.outcome ?? 'walkover') : null;
  return formatResultLine(match.value.scores, outcome);
});

// Can start match
// Also handles in_progress + no scores: stale state from seeded data or a failed start call.
// Showing Start Match lets the scorekeeper initialize the score doc and unblock scoring.
const canStartMatch = computed(() => {
  if (!match.value?.participant1Id || !match.value.participant2Id) return false;
  if (match.value.status === 'ready') return true;
  if (match.value.status === 'in_progress' && match.value.scores.length === 0) return true;
  return false;
});

// ---------------------------------------------------------------- serving (#280)

const firstServer = ref<RallySide | null>(null);
const firstServerPlayer = ref<PartnerIndex | null>(null);
const startReady = computed(() => firstServer.value !== null && (!isDoubles.value || firstServerPlayer.value !== null));
watch(firstServer, () => {
  firstServerPlayer.value = isDoubles.value ? null : 0;
});

/** Where serving is known from: this game's anchor, or the end of the previous game on this device. */
const resolvedAnchor = computed<ServeAnchor | null>(() => {
  const game = currentGame.value;
  if (!game || !match.value) return null;
  const own = rallyLog.gameLog(game.gameNumber).anchor;
  if (own) return own;
  const previous = match.value.scores.find((g) => g.gameNumber === game.gameNumber - 1);
  if (!previous?.isComplete || !previous.winnerId) return null;
  const previousLog = rallyLog.gameLog(previous.gameNumber);
  if (!previousLog.anchor) return null;
  const rallies = reconcileRallies(previousLog.anchor, previousLog.rallies, previous.score1, previous.score2);
  if (!rallies) return null;
  return nextGameAnchor(serveState(previousLog.anchor, rallies), sideOf(previous.winnerId));
});

/** The rallies of this game since the anchor, lined up with the confirmed score. */
const knownRallies = computed<RallySide[] | null>(() => {
  const game = currentGame.value;
  if (!game) return null;
  const base = resolvedAnchor.value ?? { score1: 0, score2: 0 };
  return reconcileRallies(base, rallyLog.gameLog(game.gameNumber).rallies, game.score1, game.score2);
});

/** Points in the score that this device did not see (scored on another device): their order is a guess. */
const guessedRallies = computed(() => {
  const game = currentGame.value;
  const rallies = knownRallies.value;
  if (!game || !rallies) return 0;
  const stored = rallyLog.gameLog(game.gameNumber).rallies;
  const count = (list: readonly RallySide[], side: RallySide): number => list.filter((s) => s === side).length;
  return (['participant1', 'participant2'] as const).reduce((sum, side) => sum + Math.max(0, count(rallies, side) - count(stored, side)), 0);
});

// Drop rallies the score no longer has (a refused tap, an undo on another device); guesses are never stored.
watch(knownRallies, (rallies) => {
  const game = currentGame.value;
  if (!game || !rallies || game.isComplete || guessedRallies.value > 0) return;
  const stored = rallyLog.gameLog(game.gameNumber).rallies;
  if (stored.length !== rallies.length) rallyLog.setRallies(game.gameNumber, rallies);
});

const serve = computed(() => {
  if (match.value?.status !== 'in_progress' || !currentGame.value || currentGame.value.isComplete) return null;
  const anchor = resolvedAnchor.value;
  const rallies = knownRallies.value;
  if (!anchor || !rallies) return null;
  return serveState(anchor, rallies);
});

const serverLabel = (side: RallySide): string => {
  const state = serve.value;
  if (!state || state.servingSide !== side) return '';
  return isDoubles.value ? `Serving: ${shortName(partnersOf(side)[state.serverPlayer])}` : 'Serving';
};
/** Doubles partners of a side, the server first. */
const tilePartners = (side: RallySide): string[] => {
  const partners = partnersOf(side);
  const state = serve.value;
  if (state && state.servingSide === side && state.serverPlayer === 1) return [partners[1], partners[0]];
  return partners;
};

// Asking who serves when this device has no record (another device started the match, cleared storage).
const askServerSide = ref<RallySide | null>(null);
const askServerPlayer = ref<PartnerIndex | null>(null);
const chooseCurrentServer = (): void => {
  const game = currentGame.value;
  if (!game || !askServerSide.value || (isDoubles.value && askServerPlayer.value === null)) return;
  rallyLog.setAnchor(game.gameNumber, {
    score1: game.score1,
    score2: game.score2,
    server: askServerSide.value,
    serverPlayer: askServerPlayer.value ?? 0,
  });
  askServerSide.value = null;
  askServerPlayer.value = null;
};
watch(askServerSide, () => {
  askServerPlayer.value = null;
  if (!isDoubles.value) chooseCurrentServer();
});
watch(askServerPlayer, (player) => {
  if (player !== null) chooseCurrentServer();
});

// ---------------------------------------------------------------- cues: game point, interval, sides

const cues = computed(() => {
  if (!match.value || match.value.status !== 'in_progress') return [];
  return pointCues(match.value.scores, sideId('participant1'), sideId('participant2'), scoringConfig.value).map((cue) => ({
    side: cue.side,
    text: `${cue.kind === 'match' ? 'Match point' : 'Game point'}, ${sideName(cue.side)}`,
  }));
});

/** Closing the current game would also win the match. */
const decidesMatch = computed(() => {
  const game = currentGame.value;
  if (!match.value || !game || !currentGameReadyToComplete.value) return false;
  const winnerId = sideId(game.score1 > game.score2 ? 'participant1' : 'participant2');
  const closed = match.value.scores.map((g) => (g.gameNumber === game.gameNumber ? { ...g, isComplete: true, winnerId } : g));
  return determineWinner(closed, sideId('participant1'), sideId('participant2'), scoringConfig.value).isComplete;
});

const gameWonMessage = computed(() => {
  const game = currentGame.value;
  if (!game || !currentGameReadyToComplete.value) return '';
  const winner = sideName(game.score1 > game.score2 ? 'participant1' : 'participant2');
  return `Game ${game.gameNumber} to ${winner}, ${Math.max(game.score1, game.score2)}-${Math.min(game.score1, game.score2)}. Confirm to continue.`;
});
const confirmLabel = computed(() => (decidesMatch.value ? 'Confirm game and end match' : `Confirm game ${currentGame.value?.gameNumber ?? ''}`));

const endMatchSummary = computed(() => {
  const game = currentGame.value;
  if (!match.value || !game) return '';
  const winnerSide: RallySide = game.score1 > game.score2 ? 'participant1' : 'participant2';
  const closed = match.value.scores.map((g) => (g.gameNumber === game.gameNumber ? { ...g, isComplete: true } : g));
  const wins1 = gamesWon.value.p1 + (winnerSide === 'participant1' ? 1 : 0);
  const wins2 = gamesWon.value.p2 + (winnerSide === 'participant2' ? 1 : 0);
  const games = winnerSide === 'participant1' ? `${wins1}-${wins2}` : `${wins2}-${wins1}`;
  // A result reads from the winner's side (R-09): "30-29, 0-21, 21-3", not the entry order.
  const fromWinner = winnerSide === 'participant1' ? closed : closed.map((g) => ({ ...g, score1: g.score2, score2: g.score1 }));
  return `${sideName(winnerSide)} wins ${games}, ${formatScoreLine(fromWinner)}. The result is sent and the court is freed.`;
});

const orderedSides = computed<RallySide[]>(() => (rallyLog.log.value.swapped ? ['participant2', 'participant1'] : ['participant1', 'participant2']));
const swapSides = (): void => rallyLog.setSwapped(!rallyLog.log.value.swapped);
const sideScore = (side: RallySide): number => (currentGame.value ? (side === 'participant1' ? currentGame.value.score1 : currentGame.value.score2) : 0);
const liveAnnouncement = computed(() => (currentGame.value ? `${participant1Name.value} ${currentGame.value.score1}, ${participant2Name.value} ${currentGame.value.score2}` : ''));

const notify = (text: string): void => {
  snackbar.value = { show: true, text };
};

// ---------------------------------------------------------------- header (#280)

// The court the match was on stays in the header after completion (the server frees the court).
const lastCourtName = ref('');
const courtName = computed(() => {
  const fromMatch = match.value?.courtName;
  if (fromMatch) return fromMatch;
  const court = match.value?.courtId ? tournamentStore.courts.find((c) => c.id === match.value?.courtId) : undefined;
  return court?.name || lastCourtName.value;
});
watch(courtName, (name) => {
  if (name) lastCourtName.value = name;
}, { immediate: true });

const categoryName = computed(() => {
  if (!match.value?.categoryId) return '';
  const category = tournamentStore.categories.find((c) => c.id === match.value?.categoryId);
  return category?.name || match.value.categoryName || '';
});
const headerPlace = computed(() => [courtName.value, categoryName.value, match.value ? `Round ${match.value.round}` : ''].filter(Boolean).join(' · '));
const headerTitle = computed(() => `${participant1Name.value} vs ${participant2Name.value}`);

onMounted(async () => {
  const categoryId = route.query.category as string | undefined;
  const levelId = route.query.level as string | undefined;

  try {
    // A PIN volunteer has no staff token: the tournament comes from the volunteer session (same as VolunteerLayout).
    const session = volunteerAccessStore.currentSession;
    if (!authStore.isAuthenticated && session && session.tournamentId === tournamentId.value) {
      await tournamentStore.loadVolunteerTournament(tournamentId.value, session);
    } else {
      await tournamentStore.fetchTournament(tournamentId.value);
      tournamentStore.subscribeTournament(tournamentId.value);
    }
    await matchStore.fetchMatch(tournamentId.value, matchId.value, categoryId, levelId);
    matchStore.subscribeMatch(tournamentId.value, matchId.value, categoryId, levelId);
    // Names come with the match (#301, T-39): only organizers, who may read the roster, load it as a fallback.
    // Scorekeepers and PIN volunteers never request /players or /registrations.
    if (authStore.isOrganizer === true && !isPinScorer.value) {
      registrationStore.subscribeRegistrations(tournamentId.value);
      registrationStore.subscribePlayers(tournamentId.value);
    }
  } catch (error) {
    console.error('Error loading the scoring page:', error);
    const errorMessage = error instanceof Error ? error.message : '';
    if (errorMessage.toLowerCase().includes('match not found')) {
      pageError.value = 'Match not found';
    } else if (errorMessage.toLowerCase().includes('tournament not found')) {
      pageError.value = 'Tournament not found';
    } else {
      pageError.value = 'Failed to load scoring page';
    }
  } finally {
    initialized.value = true;
    // Proactive session check: show re-PIN dialog immediately if the scorer
    // lands on this page with an already-expired session rather than waiting
    // for the first tap to fail.
    if (volunteerAccessStore.isVolunteerDevice && !volunteerAccessStore.hasValidSession(tournamentId.value, 'scorekeeper')) {
      showRepinDialog.value = true;
    }
  }
});

onUnmounted(() => {
  tournamentStore.unsubscribeAll();
  matchStore.clearCurrentMatch();
});

// ---------------------------------------------------------------- commands

async function startMatch() {
  if (!startReady.value || !firstServer.value) return;
  if (!checkSessionOrPrompt()) return;
  loading.value = true;
  try {
    rallyLog.setAnchor(1, { score1: 0, score2: 0, server: firstServer.value, serverPlayer: firstServerPlayer.value ?? 0 });
    await scoringStore.startMatch(
      tournamentId.value,
      matchId.value,
      match.value?.categoryId,
      match.value?.levelId
    );
    notificationStore.showToast('success', 'Match started!');
  } catch (error) {
    handleScoringError(error, 'Failed to start match');
  } finally {
    loading.value = false;
  }
}

async function addPoint(participant: RallySide) {
  if (isMatchComplete.value || !match.value || scoreEntryLocked.value || tapBusy(participant, 1)) return;
  if (!checkSessionOrPrompt()) return;
  const game = currentGame.value;
  if (!game) return;
  const before = { score1: game.score1, score2: game.score2 };
  const after = { score1: before.score1 + (participant === 'participant1' ? 1 : 0), score2: before.score2 + (participant === 'participant2' ? 1 : 0) };
  rallyLog.recordRally(game.gameNumber, participant);

  try {
    await scoringStore.updateScore(
      tournamentId.value,
      matchId.value,
      participant,
      match.value.categoryId,
      match.value.levelId
    );
    if (reachedInterval(before, after, scoringConfig.value)) {
      if (isDecidingGame(game.gameNumber, scoringConfig.value)) {
        changeEndsLeader.value = sideName(after.score1 > after.score2 ? 'participant1' : 'participant2');
        showChangeEndsDialog.value = true;
      } else {
        notify('Interval. 60 seconds.');
      }
    }
  } catch (error) {
    handleScoringError(error, 'Failed to update score');
  }
}

async function removePoint(participant: RallySide) {
  if (isMatchComplete.value || !match.value || tapBusy(participant, -1)) return;
  if (!checkSessionOrPrompt()) return;
  const game = currentGame.value;
  if (game) {
    const rallies = [...rallyLog.gameLog(game.gameNumber).rallies];
    const index = rallies.lastIndexOf(participant);
    if (index >= 0) {
      rallies.splice(index, 1);
      rallyLog.setRallies(game.gameNumber, rallies);
    }
  }

  try {
    await scoringStore.decrementScore(
      tournamentId.value,
      matchId.value,
      participant,
      match.value.categoryId,
      match.value.levelId
    );
  } catch (error) {
    handleScoringError(error, 'Failed to update score');
  }
}

/**
 * The side whose point "Undo last point" removes: the last rally this device knows of; when the order is not known
 * (points from another device) and both sides have points, the scorer picks the side.
 */
const undoTarget = computed<RallySide | 'ask' | null>(() => {
  const game = currentGame.value;
  if (!game || game.isComplete || game.score1 + game.score2 === 0) return null;
  const rallies = knownRallies.value ?? [];
  // Points this pad did not see are put first, so the last rally is known whenever the pad scored one itself.
  if (rallies.length > guessedRallies.value) return rallies[rallies.length - 1];
  if (game.score1 > 0 && game.score2 === 0) return 'participant1';
  if (game.score2 > 0 && game.score1 === 0) return 'participant2';
  return 'ask';
});

async function undoLastPoint(): Promise<void> {
  const target = undoTarget.value;
  if (!target || target === 'ask') return;
  await removePoint(target);
}

async function completeCurrentGame() {
  if (isMatchComplete.value || !match.value || !currentGameReadyToComplete.value) return;
  if (decidesMatch.value) {
    showEndMatchDialog.value = true;
    return;
  }
  await confirmGame();
}

async function confirmGame(): Promise<void> {
  if (isMatchComplete.value || !match.value || !currentGameReadyToComplete.value) return;
  if (!checkSessionOrPrompt()) return;
  const endsMatch = decidesMatch.value;
  showEndMatchDialog.value = false;
  loading.value = true;
  try {
    await scoringStore.completeCurrentGame(
      tournamentId.value,
      matchId.value,
      match.value.categoryId,
      match.value.levelId
    );
    if (endsMatch) {
      notificationStore.showToast('success', 'Match complete. Result sent.');
    } else {
      // Players change ends between games; the pad follows them.
      swapSides();
      notify('Change ends. Sides swapped on the pad.');
    }
  } catch (error) {
    handleScoringError(error, 'Failed to complete game');
  } finally {
    loading.value = false;
  }
}

async function undoFromEndMatchDialog(): Promise<void> {
  showEndMatchDialog.value = false;
  await undoLastPoint();
}

function swapFromChangeEnds(): void {
  showChangeEndsDialog.value = false;
  swapSides();
}

async function recordEarlyEnd(winnerId: string, outcome: EarlyEndOutcome): Promise<void> {
  if (!match.value) return;
  loading.value = true;
  try {
    await scoringStore.recordWalkover(
      tournamentId.value,
      matchId.value,
      winnerId,
      match.value.categoryId,
      match.value.levelId,
      outcome === 'retired' ? 'withdrawal' : 'no_show',
      undefined,
      outcome,
    );
    showEndEarlyDialog.value = false;
    const winner = sideName(sideOf(winnerId));
    notificationStore.showToast('success', outcome === 'retired' ? `Retirement recorded. ${winner} wins.` : `Walkover recorded. ${winner} wins.`);
    returnToMatchList();
  } catch (error) {
    console.error('Error ending the match early:', error);
    notificationStore.showToast('error', `Could not record the result. ${error instanceof Error ? error.message : 'Please try again.'}`);
  } finally {
    loading.value = false;
  }
}

function onScoreCorrected() {
  showCorrectionDialog.value = false;
}

const returnToMatchList = (): void => {
  void router.push(scoringReturnRoute({
    tournamentId: tournamentId.value,
    pinVolunteer: isVolunteerScorekeeperMode.value,
    canManage: authStore.canManageTournament(tournamentId.value, tournament.value?.orgId),
  }));
};

const goBack = (): void => {
  returnToMatchList();
};
</script>

<template>
  <v-container
    v-if="pageError"
    class="fill-height"
  >
    <v-row
      justify="center"
      align="center"
    >
      <v-col
        cols="12"
        md="8"
        lg="6"
      >
        <v-card>
          <v-card-text class="text-center py-8">
            <v-icon
              size="64"
              color="grey-lighten-1"
            >
              mdi-alert-circle-outline
            </v-icon>
            <h2 class="text-h6 mt-4">
              {{ pageError }}
            </h2>
            <p class="text-body-2 text-medium-emphasis mt-2">
              The scoring page could not be opened for this route.
            </p>
            <v-btn
              class="mt-4"
              color="primary"
              @click="goBack()"
            >
              Go Back
            </v-btn>
          </v-card-text>
        </v-card>
      </v-col>
    </v-row>
  </v-container>

  <v-container
    v-else-if="match"
    class="fill-height scoring-shell"
  >
    <v-row
      class="scoring-shell__row"
      justify="center"
      align="center"
    >
      <v-col
        cols="12"
        md="10"
        lg="8"
      >
        <!-- Phone header: place on line 1 (may wrap), games on line 2 (never truncated) (#244, #280) -->
        <div
          v-if="isPhone"
          class="scoring-shell__phone-bar mb-2"
          data-testid="scoring-phone-bar"
        >
          <v-btn
            icon="mdi-arrow-left"
            variant="text"
            size="44"
            aria-label="Back to match list"
            @click="goBack()"
          />
          <div class="scoring-shell__phone-lines">
            <!-- The phone header's one h1 (the desktop header has its own). -->
            <h1 class="scoring-shell__phone-place">
              {{ headerPlace }}
            </h1>
            <div
              v-if="match.scores.length > 0"
              class="text-subtitle-1 font-weight-bold"
              data-testid="scoring-games-line"
            >
              Games {{ gamesWon.p1 }}-{{ gamesWon.p2 }}
            </div>
          </div>
          <v-icon
            v-if="pendingPoints > 0"
            color="warning"
            size="20"
            :aria-label="`${pendingPoints} pending sync`"
          >
            mdi-cloud-upload-outline
          </v-icon>
          <v-menu v-if="(match.status === 'in_progress' || match.status === 'ready') && (canUseManualEntry || canEndEarly)">
            <template #activator="{ props }">
              <v-btn
                v-bind="props"
                icon="mdi-dots-vertical"
                variant="text"
                size="44"
                aria-label="More scoring actions"
              />
            </template>
            <v-list density="compact">
              <v-list-item
                v-if="canUseManualEntry"
                prepend-icon="mdi-clipboard-edit"
                @click="showManualScoreDialog = true"
              >
                Manual Entry
              </v-list-item>
              <v-list-item
                v-if="canEndEarly"
                prepend-icon="mdi-flag"
                @click="showEndEarlyDialog = true"
              >
                End match early
              </v-list-item>
            </v-list>
          </v-menu>
        </div>

        <!-- Header -->
        <v-card
          v-else
          class="scoring-shell__header mb-4"
          elevation="0"
        >
          <v-card-text class="scoring-shell__header-body pa-4 pa-sm-5">
            <div class="d-flex align-center flex-wrap ga-3">
              <div class="scoring-shell__header-brand">
                <v-btn
                  icon="mdi-arrow-left"
                  variant="text"
                  class="scoring-shell__back-btn"
                  aria-label="Back to match list"
                  @click="goBack()"
                />
                <TournamentBrandMark
                  :tournament-name="tournament?.name || 'Tournament'"
                  :logo-url="tournamentLogoUrl"
                  fallback-icon="mdi-scoreboard"
                  :width="72"
                  :height="72"
                  class="scoring-shell__brand-mark"
                />
                <div class="scoring-shell__header-text">
                  <div class="scoring-shell__tournament mb-1">
                    {{ tournament?.name }}
                  </div>
                  <h1 class="text-h5 scoring-shell__title">
                    {{ headerTitle }}
                  </h1>
                  <p class="text-body-2 scoring-shell__subtitle mb-0">
                    {{ headerPlace }}
                  </p>
                  <p
                    v-if="match.scores.length > 0"
                    class="text-subtitle-1 font-weight-bold mb-0"
                    data-testid="scoring-games-line"
                  >
                    Games {{ gamesWon.p1 }}-{{ gamesWon.p2 }}
                  </p>
                </div>
              </div>
              <v-spacer />
              <div class="d-flex align-center ga-2 flex-wrap scoring-shell__status-row">
                <v-btn
                  v-if="canUseManualEntry && (match.status === 'in_progress' || match.status === 'ready')"
                  variant="outlined"
                  class="manual-entry-button"
                  prepend-icon="mdi-clipboard-edit"
                  @click="showManualScoreDialog = true"
                >
                  Manual Entry
                </v-btn>
                <v-chip
                  :color="match.status === 'in_progress' ? 'success' : undefined"
                  size="small"
                  variant="tonal"
                  class="scoring-shell__status-chip"
                >
                  {{ statusLabel }}
                </v-chip>
              </div>
            </div>
          </v-card-text>
        </v-card>

        <!-- Previous Games -->
        <v-card
          v-if="match.scores.filter((s) => s.isComplete).length > 0 && !isPhone && !isMatchComplete"
          class="mb-4 scoring-shell__history"
          elevation="0"
        >
          <v-card-title class="text-subtitle-1">
            Previous Games
          </v-card-title>
          <v-card-text>
            <v-row justify="center">
              <v-col
                v-for="(game, index) in match.scores.filter((s) => s.isComplete)"
                :key="index"
                cols="auto"
              >
                <v-chip variant="outlined">
                  Game {{ game.gameNumber }}: {{ game.score1 }}-{{ game.score2 }}
                  ({{ game.winnerId === match.participant1Id ? participant1Name : participant2Name }})
                </v-chip>
              </v-col>
            </v-row>
          </v-card-text>
        </v-card>

        <!-- Ready: who is playing, who serves first (#280) -->
        <v-card
          v-if="canStartMatch"
          class="mb-4 text-center scoring-shell__start"
          elevation="0"
          data-testid="scoring-ready"
        >
          <v-card-text>
            <div class="scoring-ready__names mb-2">
              <div class="text-h6">
                {{ participant1Name }}
              </div>
              <div class="text-body-2 text-medium-emphasis">
                vs
              </div>
              <div class="text-h6">
                {{ participant2Name }}
              </div>
            </div>
            <p class="text-body-2 text-medium-emphasis mb-4">
              {{ headerPlace }}
            </p>
            <div
              id="first-server-label"
              class="text-subtitle-2 mb-2"
            >
              Who serves first?
            </div>
            <v-btn-toggle
              v-model="firstServer"
              mandatory
              divided
              variant="outlined"
              color="primary"
              class="scoring-ready__toggle mb-2"
              aria-labelledby="first-server-label"
            >
              <v-btn value="participant1">
                {{ participant1Name }}
              </v-btn>
              <v-btn value="participant2">
                {{ participant2Name }}
              </v-btn>
            </v-btn-toggle>
            <template v-if="isDoubles && firstServer">
              <div
                id="first-server-player-label"
                class="text-subtitle-2 mt-2 mb-2"
              >
                Server
              </div>
              <v-btn-toggle
                v-model="firstServerPlayer"
                mandatory
                divided
                variant="outlined"
                color="primary"
                class="scoring-ready__toggle mb-2"
                aria-labelledby="first-server-player-label"
              >
                <v-btn :value="0">
                  {{ partnersOf(firstServer)[0] }}
                </v-btn>
                <v-btn :value="1">
                  {{ partnersOf(firstServer)[1] }}
                </v-btn>
              </v-btn-toggle>
            </template>
            <p class="text-caption text-medium-emphasis mb-4">
              Ask the players who won the toss.
            </p>
            <v-btn
              color="success"
              size="x-large"
              prepend-icon="mdi-play"
              :loading="loading"
              :disabled="!startReady"
              @click="startMatch"
            >
              Start Match
            </v-btn>
          </v-card-text>
        </v-card>

        <!-- Scoring Interface -->
        <v-card
          v-else-if="match.status === 'in_progress' && currentGame"
          class="scoring-shell__live"
          theme="courtmasterDarkTheme"
          elevation="0"
        >
          <v-card-text>
            <div
              class="text-center"
              :class="isPhone ? 'mb-1' : 'mb-3'"
            >
              <p class="text-overline text-medium-emphasis mb-1">
                Game {{ currentGame.gameNumber }}
              </p>
              <div class="d-flex justify-center flex-wrap ga-2">
                <v-chip
                  v-for="cue in cues"
                  :key="cue.side"
                  color="warning"
                  variant="tonal"
                  size="small"
                  data-testid="point-cue"
                >
                  {{ cue.text }}
                </v-chip>
                <v-chip
                  v-if="pendingPoints > 0"
                  color="warning"
                  size="small"
                  variant="tonal"
                  prepend-icon="mdi-cloud-upload-outline"
                  data-testid="pending-sync-badge"
                >
                  {{ pendingPoints }} point{{ pendingPoints === 1 ? '' : 's' }} pending sync
                </v-chip>
              </div>
            </div>

            <!-- No serving record on this device: ask once, then the pad follows the rallies. -->
            <div
              v-if="!serve && !currentGameReadyToComplete"
              class="text-center mb-3"
              data-testid="ask-server"
            >
              <div
                id="current-server-label"
                class="text-subtitle-2 mb-2"
              >
                Who is serving now?
              </div>
              <v-btn-toggle
                v-model="askServerSide"
                divided
                variant="outlined"
                color="primary"
                class="scoring-ready__toggle"
                aria-labelledby="current-server-label"
              >
                <v-btn value="participant1">
                  {{ participant1Name }}
                </v-btn>
                <v-btn value="participant2">
                  {{ participant2Name }}
                </v-btn>
              </v-btn-toggle>
              <v-btn-toggle
                v-if="isDoubles && askServerSide"
                v-model="askServerPlayer"
                divided
                variant="outlined"
                color="primary"
                class="scoring-ready__toggle mt-2"
                aria-label="Server"
              >
                <v-btn :value="0">
                  {{ partnersOf(askServerSide)[0] }}
                </v-btn>
                <v-btn :value="1">
                  {{ partnersOf(askServerSide)[1] }}
                </v-btn>
              </v-btn-toggle>
            </div>

            <v-row class="score-tiles">
              <template
                v-for="(side, index) in orderedSides"
                :key="side"
              >
                <v-col
                  v-if="index === 1 && !isPhone"
                  sm="2"
                  class="d-flex align-center justify-center score-divider"
                >
                  <span class="text-h5 text-medium-emphasis">vs</span>
                </v-col>
                <v-col
                  cols="6"
                  sm="5"
                  class="text-center"
                >
                  <v-card
                    variant="outlined"
                    class="pa-4 score-card"
                    :class="{
                      'score-serving': serve?.servingSide === side,
                      'score-card--locked': scoreEntryLocked,
                    }"
                    role="button"
                    tabindex="0"
                    :aria-label="`Add point for ${sideName(side)}, current score ${sideScore(side)}`"
                    :aria-disabled="scoreEntryLocked"
                    :data-testid="`score-tile-${side}`"
                    @click="addPoint(side)"
                    @keydown.enter.prevent="addPoint(side)"
                    @keydown.space.prevent="addPoint(side)"
                  >
                    <div class="score-card__top">
                      <v-chip
                        v-if="serverLabel(side)"
                        size="small"
                        color="primary"
                        variant="flat"
                        prepend-icon="mdi-badminton"
                        data-testid="serving-chip"
                      >
                        {{ serverLabel(side) }}
                      </v-chip>
                    </div>
                    <h3
                      v-if="!isDoubles"
                      class="text-subtitle-1 font-weight-bold mb-2 score-card__name"
                    >
                      {{ sideName(side) }}
                    </h3>
                    <div
                      v-else
                      class="mb-2 score-card__name"
                    >
                      <div
                        v-for="(partner, partnerIndex) in tilePartners(side)"
                        :key="partner"
                        :class="partnerIndex === 0 ? 'text-subtitle-1 font-weight-bold' : 'text-body-2'"
                      >
                        {{ partner }}
                      </div>
                    </div>
                    <div
                      class="score-card__score"
                    >
                      {{ sideScore(side) }}
                    </div>
                    <div
                      class="text-body-2 score-card__court"
                      data-testid="service-court"
                    >
                      {{ serve?.servingSide === side ? (serve.court === 'right' ? 'Right court' : 'Left court') : '' }}
                    </div>
                  </v-card>
                </v-col>
              </template>
            </v-row>

            <div
              class="sr-only"
              aria-live="polite"
            >
              {{ liveAnnouncement }}
            </div>

            <!-- Controls under the tiles: one undo for the last rally, and swap sides (#279, #280) -->
            <div class="score-controls mt-3">
              <v-menu v-if="undoTarget === 'ask'">
                <template #activator="{ props }">
                  <v-btn
                    v-bind="props"
                    variant="tonal"
                    prepend-icon="mdi-undo"
                    class="score-controls__undo"
                    data-testid="undo-last-point"
                  >
                    Undo last point
                  </v-btn>
                </template>
                <v-list density="compact">
                  <v-list-subheader>Who won the last rally?</v-list-subheader>
                  <v-list-item @click="removePoint('participant1')">
                    {{ participant1Name }}
                  </v-list-item>
                  <v-list-item @click="removePoint('participant2')">
                    {{ participant2Name }}
                  </v-list-item>
                </v-list>
              </v-menu>
              <v-btn
                v-else
                variant="tonal"
                prepend-icon="mdi-undo"
                class="score-controls__undo"
                data-testid="undo-last-point"
                :disabled="!undoTarget || (undoTarget !== null && tapBusy(undoTarget, -1))"
                @click="undoLastPoint"
              >
                Undo last point
              </v-btn>
              <v-btn
                variant="text"
                prepend-icon="mdi-swap-horizontal"
                class="score-controls__swap"
                @click="swapSides"
              >
                Swap sides
              </v-btn>
            </div>

            <p
              v-if="currentGameReadyToComplete"
              class="text-center text-body-2 mt-4 font-weight-medium"
              data-testid="game-won-message"
            >
              {{ gameWonMessage }}
            </p>
            <p
              v-else-if="!isPhone"
              class="text-center text-body-2 text-medium-emphasis mt-4"
            >
              Tap the side that won the rally.
            </p>

            <v-btn
              v-if="currentGameReadyToComplete"
              color="primary"
              size="large"
              block
              class="mt-4"
              :loading="loading"
              :disabled="Boolean(completeBlockedReason)"
              data-testid="confirm-game"
              @click="completeCurrentGame"
            >
              {{ confirmLabel }}
            </v-btn>
            <p
              v-if="currentGameReadyToComplete && completeBlockedReason"
              class="text-center text-caption text-warning mt-2"
            >
              {{ completeBlockedReason }}
            </p>
          </v-card-text>

          <v-divider v-if="!isPhone" />

          <v-card-actions
            v-if="!isPhone || isPinScorer"
            class="justify-center"
          >
            <v-btn
              v-if="canEndEarly"
              variant="text"
              color="warning"
              prepend-icon="mdi-flag"
              @click="showEndEarlyDialog = true"
            >
              End match early
            </v-btn>
            <p
              v-else
              class="text-body-2 text-medium-emphasis text-center mb-0"
              data-testid="pin-ask-organizer"
            >
              Need to fix a result or record a walkover? Ask the organizer.
            </p>
          </v-card-actions>
        </v-card>

        <!-- Match Complete -->
        <v-card
          v-else-if="isMatchComplete"
          class="text-center scoring-shell__complete"
          elevation="0"
        >
          <v-card-text>
            <v-icon
              size="64"
              color="success"
              class="mb-4"
            >
              mdi-trophy
            </v-icon>
            <h2 class="text-h5 font-weight-bold">
              Match Complete
            </h2>
            <v-chip
              v-if="match.status === 'walkover'"
              size="small"
              variant="tonal"
              class="mt-2"
            >
              {{ statusLabel }}
            </v-chip>
            <p class="text-body-1 mt-2">
              Winner: {{ match.winnerId === match.participant1Id ? participant1Name : participant2Name }}
            </p>
            <p
              v-if="finalResultLine"
              class="text-body-2 text-medium-emphasis mt-2"
              data-testid="final-result-line"
            >
              {{ finalResultLine }}
            </p>
            <v-btn
              color="primary"
              class="mt-4"
              @click="goBack()"
            >
              Back to Matches
            </v-btn>

            <v-btn
              v-if="canCorrectMatch"
              color="warning"
              variant="outlined"
              class="mt-4 ml-2"
              prepend-icon="mdi-pencil"
              @click="showCorrectionDialog = true"
            >
              Correct Score
            </v-btn>
            <p
              v-else-if="isPinScorer"
              class="text-body-2 text-medium-emphasis mt-4 mb-0"
            >
              Need to fix a result or record a walkover? Ask the organizer.
            </p>
          </v-card-text>
        </v-card>
      </v-col>
    </v-row>
  </v-container>

  <!-- Loading -->
  <v-container
    v-else
    class="fill-height"
  >
    <v-row
      align="center"
      justify="center"
    >
      <v-progress-circular
        v-if="!initialized"
        indeterminate
        size="64"
        color="primary"
      />
      <v-alert
        v-else
        type="error"
        variant="tonal"
      >
        Failed to load match details.
      </v-alert>
    </v-row>
  </v-container>

  <v-snackbar
    v-model="snackbar.show"
    location="top"
    timeout="6000"
  >
    {{ snackbar.text }}
  </v-snackbar>

  <!-- The deciding game is confirmed only through this dialog (#279) -->
  <v-dialog
    v-model="showEndMatchDialog"
    max-width="480"
    persistent
  >
    <v-card>
      <v-card-title class="text-wrap">
        End the match?
      </v-card-title>
      <v-card-text>{{ endMatchSummary }}</v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn
          variant="text"
          min-height="44"
          @click="undoFromEndMatchDialog"
        >
          Undo last point
        </v-btn>
        <v-btn
          color="primary"
          variant="flat"
          min-height="44"
          :loading="loading"
          @click="confirmGame"
        >
          End match
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>

  <!-- Change of ends at the interval of the deciding game (#280) -->
  <v-dialog
    v-model="showChangeEndsDialog"
    max-width="480"
  >
    <v-card>
      <v-card-title>Change ends</v-card-title>
      <v-card-text>{{ changeEndsLeader }} reached {{ Math.ceil(scoringConfig.pointsToWin / 2) }} in the deciding game. Players change ends.</v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn
          variant="text"
          min-height="44"
          @click="showChangeEndsDialog = false"
        >
          Not now
        </v-btn>
        <v-btn
          color="primary"
          variant="flat"
          min-height="44"
          @click="swapFromChangeEnds"
        >
          Swap sides
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>

  <WalkoverDialog
    v-if="canEndEarly"
    v-model="showEndEarlyDialog"
    :match="match"
    :loading="loading"
    @confirm="recordEarlyEnd"
  />

  <ManualScoreDialog
    v-if="canUseManualEntry && tournament"
    v-model="showManualScoreDialog"
    :match="match"
    :tournament-id="tournamentId"
    :tournament="tournament"
    :categories="tournamentStore.categories"
    :can-end-early="canEndEarly"
    @saved="showManualScoreDialog = false"
  />

  <!-- Score Correction Dialog -->
  <score-correction-dialog
    v-if="canCorrectMatch"
    v-model="showCorrectionDialog"
    :match="match"
    :tournament-id="tournamentId"
    :category-id="match?.categoryId"
    :scoring-config="scoringConfig"
    @corrected="onScoreCorrected"
  />

  <!-- Session Expired / Re-PIN Dialog -->
  <v-dialog
    v-model="showRepinDialog"
    max-width="380"
    persistent
  >
    <v-card>
      <v-card-title class="text-h6 pt-5 px-5">
        Session expired
      </v-card-title>
      <v-card-text class="px-5">
        <p class="text-body-2 mb-4">
          Your scorekeeper session has expired or the PIN was changed. Re-enter the PIN to continue scoring.
        </p>
        <v-alert
          v-if="repinError"
          type="error"
          variant="tonal"
          density="compact"
          class="mb-3"
        >
          {{ repinError }}
        </v-alert>
        <v-text-field
          v-model="repinValue"
          label="Scorekeeper PIN"
          type="password"
          autocomplete="one-time-code"
          variant="outlined"
          density="comfortable"
          autofocus
          :disabled="repinSubmitting"
          @keyup.enter="submitRepin"
        />
      </v-card-text>
      <v-card-actions class="px-5 pb-5">
        <v-spacer />
        <v-btn
          color="primary"
          variant="flat"
          :loading="repinSubmitting"
          :disabled="!repinValue.trim() || repinSubmitting"
          @click="submitRepin"
        >
          Renew session
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<style scoped>
.scoring-shell {
  position: relative;
  overflow: hidden;
  background: rgb(var(--v-theme-background));
}

.scoring-shell__row {
  position: relative;
  z-index: 1;
  min-height: calc(100vh - 164px);
}

.scoring-shell__header,
.scoring-shell__games-summary,
.scoring-shell__history,
.scoring-shell__start,
.scoring-shell__live,
.scoring-shell__complete {
  border: 1px solid var(--cm-line);
  border-radius: var(--cm-radius-card);
  background: var(--cm-surface);
}

.scoring-shell__header {
  border-color: rgba(var(--v-theme-primary), 0.16);
}

.scoring-shell__back-btn {
  background: rgba(var(--v-theme-primary), 0.08);
}

.scoring-shell__header-brand {
  display: flex;
  align-items: center;
  gap: 14px;
  min-width: 0;
}

.scoring-shell__brand-mark {
  flex-shrink: 0;
}

.scoring-shell__eyebrow {
  letter-spacing: 0.14em;
  color: rgba(var(--v-theme-primary), 0.85);
}

.scoring-shell__tournament {
  font-size: 0.82rem;
  font-weight: 700;
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: var(--cm-muted);
}

.scoring-shell__title {
  font-family: var(--cm-font-display);
  font-weight: 700;
  line-height: 1;
}

.scoring-shell__subtitle {
  color: rgba(var(--v-theme-on-surface), 0.68);
}

.scoring-shell__status-row {
  justify-content: flex-end;
}

.scoring-shell__phone-bar {
  display: flex;
  align-items: center;
  gap: 4px;
  min-height: 48px;
}

.scoring-shell__phone-lines {
  flex: 1;
  min-width: 0;
  line-height: 1.25;
}

.scoring-shell__phone-place {
  margin: 0;
  font-weight: 400;
  line-height: 1.4;
  font-size: 0.95rem;
  overflow-wrap: anywhere;
}

.scoring-shell__header-text {
  min-width: 0;
}

.scoring-shell__status-chip {
  letter-spacing: 0.03em;
}

/* The rally pad sits on the dark surface (gym glare): inside the dark theme the --cm-* tokens carry dark values. */
.scoring-shell__live {
  border: 1px solid var(--cm-line);
  border-radius: var(--cm-radius-card);
  background: var(--cm-bg);
  color: var(--cm-ink);
  box-shadow: none;
}

.score-card {
  cursor: pointer;
  transition: background-color 150ms ease, border-color 150ms ease;
  min-height: 220px;
  display: flex;
  flex-direction: column;
  justify-content: center;
  border-radius: var(--cm-radius-card);
  border: 2px solid var(--cm-line);
  background: var(--cm-surface);
  color: var(--cm-ink);
}

.score-card:hover {
  border-color: var(--cm-muted);
}

.score-card:active {
  background: var(--cm-primary-tint);
}

/* The accent outline marks the serving side only, never the side that is ahead. */
.score-card.score-serving {
  border-color: var(--cm-primary);
}

.score-card__top {
  min-height: 28px;
  display: flex;
  justify-content: flex-start;
}

.score-card__court {
  min-height: 20px;
  margin-top: 4px;
  color: var(--cm-muted);
}

.score-card:focus-visible {
  outline: 3px solid var(--cm-primary);
  outline-offset: 2px;
}

.score-controls {
  display: flex;
  justify-content: center;
  gap: 12px;
  flex-wrap: wrap;
}

.score-controls__undo,
.score-controls__swap {
  min-height: 48px;
}

.scoring-ready__names {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
}

.scoring-ready__toggle {
  height: auto;
  flex-wrap: wrap;
  justify-content: center;
}

.scoring-ready__toggle :deep(.v-btn) {
  min-height: 48px;
  text-transform: none;
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

.score-card.score-card--locked {
  border-color: var(--cm-ready);
  background-color: var(--cm-ready-tint);
  cursor: default;
}

.centered-input :deep(input) {
  text-align: center;
  font-weight: bold;
  font-size: 1.2rem;
}

.manual-entry-button {
  min-height: 40px;
}

.score-card__score {
  font-family: var(--cm-font-display);
  font-weight: 800;
  font-size: 6rem;
  line-height: 1;
  font-variant-numeric: tabular-nums;
}

.score-divider {
  min-height: 56px;
}

@media (max-width: 599px) {
  .scoring-shell {
    padding-top: 8px;
    padding-inline: 4px;
  }

  .scoring-shell__row {
    min-height: auto;
    align-items: flex-start !important;
    margin: 0;
    min-width: 0;
    width: 100%;
  }

  /* Vuetify columns carry v-col-* classes and no bare v-col, so match on the prefix. */
  .scoring-shell__row > [class*='v-col-'] {
    padding: 0;
    min-width: 0;
  }

  .scoring-shell__header,
  .scoring-shell__games-summary,
  .scoring-shell__history,
  .scoring-shell__start,
  .scoring-shell__live,
  .scoring-shell__complete {
    border-radius: var(--cm-radius-card);
  }

  .scoring-shell__header-body {
    padding: 14px !important;
  }

  .scoring-shell__header-brand {
    align-items: flex-start;
  }

  .scoring-shell__brand-mark {
    width: 60px;
    height: 60px;
  }

  .scoring-shell__title {
    font-size: 1.35rem !important;
  }

  .scoring-shell__status-row {
    width: 100%;
    justify-content: space-between;
    margin-top: 6px;
  }

  /* Two side-by-side score tiles, at least 160 x 200 px with 72 px digits (#280). */
  .score-card {
    min-width: 160px;
    min-height: max(200px, calc(100dvh - 64px - 64px - 56px - 160px));
    padding: 8px;
  }

  .score-tiles {
    margin-inline: -4px;
  }

  .score-tiles > [class*='v-col-'] {
    padding-inline: 4px;
  }

  .score-controls__undo {
    flex: 1 1 100%;
  }

  .score-card__score {
    font-size: clamp(4.5rem, 24vw, 6rem);
  }

  .scoring-shell__live :deep(.v-card-text) {
    padding: 8px;
  }

  .scoring-shell__live [class*='v-col-'] {
    padding-block: 4px;
  }

  /* Long doubles names: the two "who is serving" buttons stack full width and stay aligned. */
  .scoring-ready__toggle {
    flex-direction: column;
    align-items: stretch;
    width: 100%;
  }

  .manual-entry-button {
    min-height: 44px;
    padding-inline: 12px;
  }
}
</style>
