<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useDisplay } from 'vuetify';
import { useTournamentStore } from '@/stores/tournaments';
import { useMatchStore } from '@/stores/matches';
import { useRegistrationStore } from '@/stores/registrations';
import { useNotificationStore } from '@/stores/notifications';
import { useAuthStore } from '@/stores/auth';
import { useCourtQueueStore } from '@/stores/courtQueue';
import { useMatchScheduleStore } from '@/stores/schedule';
import { useParticipantResolver } from '@/composables/useParticipantResolver';
import { useMatchDisplay } from '@/composables/useMatchDisplay';
import { useCategoryStageStatus } from '@/composables/useCategoryStageStatus';
import { useDialogManager } from '@/composables/useDialogManager';
import { useCourtBoard } from '@/features/tournaments/composables/useCourtBoard';
import { isApiError } from '@/services/api';
import AssignCourtDialog from '@/features/tournaments/dialogs/AssignCourtDialog.vue';
import SelectMatchForCourtDialog from '@/features/tournaments/dialogs/SelectMatchForCourtDialog.vue';
import CallMatchDialog from '@/features/tournaments/dialogs/CallMatchDialog.vue';
import ManualScoreDialog from '@/features/tournaments/dialogs/ManualScoreDialog.vue';
import AutoScheduleDialog from '@/features/tournaments/dialogs/AutoScheduleDialog.vue';
import BaseDialog from '@/components/common/BaseDialog.vue';
import CourtGrid from '@/features/tournaments/components/CourtGrid.vue';
import ReadyQueue from '@/features/tournaments/components/ReadyQueue.vue';
import AlertsPanel from '@/features/tournaments/components/AlertsPanel.vue';
import { useTournamentStateAdvance } from '@/composables/useTournamentStateAdvance';
import type { Match, LevelDefinition, TournamentSettings } from '@/types';
import StateBanner from '@/features/tournaments/components/StateBanner.vue';
import type { ScheduleResult } from '@/scheduling/types';
import {
  buildDisplayCodeMap,
  buildGlobalMatchKey,
} from '@/features/tournaments/utils/matchDisplayIdentity';
import { logger } from '@/utils/logger';

const route = useRoute();
const router = useRouter();
const { xs } = useDisplay();
const tournamentStore = useTournamentStore();
const scheduleStore = useMatchScheduleStore();
const courtQueueStore = useCourtQueueStore();
const matchStore = useMatchStore();
const registrationStore = useRegistrationStore();
const notificationStore = useNotificationStore();
const authStore = useAuthStore();
const { getParticipantName } = useParticipantResolver();
const { getMatchDisplayName } = useMatchDisplay();
const { open: openDialog, close: closeDialog, isOpen: isDialogOpen } = useDialogManager([
  'assignCourt', 'selectMatchForCourt', 'score', 'autoSchedule', 'release', 'reset', 'share'
]);

const isAdmin = computed(() => authStore.isAdmin);
const showUnlockDialog = ref(false);


const tournamentId = computed(() => route.params.tournamentId as string);

const autoScheduleResult = ref<ScheduleResult | null>(null);
const tournament = computed(() => tournamentStore.currentTournament);
const categories = computed(() => tournamentStore.categories);
const courts = computed(() => tournamentStore.courts);
const matches = computed(() => matchStore.matches);
const categoryLevels = ref<Record<string, LevelDefinition[]>>({});

interface MatchControlScheduleSettings {
  bufferMinutes?: number;
  autoReadyLeadMinutes?: number;
  autoAssignDueWindowMinutes?: number;
}

const scheduleSettings = computed<MatchControlScheduleSettings>(
  () => (tournament.value?.settings ?? {}) as MatchControlScheduleSettings
);
const autoAssignDueWindowMs = computed(() =>
  Math.max(1, Number(scheduleSettings.value.autoAssignDueWindowMinutes ?? scheduleSettings.value.bufferMinutes ?? 10)) * 60_000
);

const registrationsById = computed(() => {
  const lookup = new Map<string, { status?: string; isCheckedIn?: boolean }>();
  for (const registration of registrationStore.registrations) {
    lookup.set(registration.id, {
      status: registration.status,
      isCheckedIn: registration.isCheckedIn,
    });
  }
  return lookup;
});

const selectedCategory = ref<string>('all');

interface QueueMatchRef {
  matchId: string;
  categoryId: string;
  levelId?: string;
}

const { categoryStageStatuses } = useCategoryStageStatus(
  categories,
  matches,
  getParticipantName
);

const levelGenerationCategories = computed(() =>
  categoryStageStatuses.value.filter((s) => s.needsLevelGeneration)
);

// Dialog state
const selectedMatch = ref<Match | null>(null);
const selectedCourtId = ref<string | null>(null);
const assignIgnoreCheckInGate = ref(false);
const releaseTargetMatch = ref<Match | null>(null);
const releaseScoreHandling = ref<'keep' | 'clear'>('keep');
const releaseHoldMatch = ref(true);

/** Create a writable computed that syncs a v-model boolean with the dialog manager. */
function dialogModel(name: string): ReturnType<typeof computed<boolean>> {
  return computed<boolean>({
    get: () => isDialogOpen(name),
    set: (value) => { if (value) openDialog(name); else closeDialog(name); },
  });
}

const showAssignCourtDialog = dialogModel('assignCourt');
const showSelectMatchForCourtDialog = dialogModel('selectMatchForCourt');
const showManualScoreDialog = dialogModel('score');
const showAutoScheduleDialog = dialogModel('autoSchedule');
const showReleaseDialog = dialogModel('release');
const showResetDialog = dialogModel('reset');

const selectedCategoryIds = ref<string[]>([]);

const autoScheduleInitialCategoryIds = ref<string[]>([]);

function openAutoScheduleDialog(): void {
  if (categories.value.length > 0) {
    selectedCategoryIds.value = categories.value.map(c => c.id);
  }
  autoScheduleInitialCategoryIds.value = [];
  openDialog('autoSchedule');
}

// ── Publish the schedule from Match Control (alert row, queue header, empty assign dialog) ──
const showPublishScheduleConfirm = ref(false);
const publishScheduleLoading = ref(false);

const hasPublishedSchedule = computed(() =>
  matches.value.some((match) => getMatchScheduleState(match) === 'published')
);

const unpublishedPendingMatches = computed(() =>
  pendingMatchAssignmentStates.value
    .filter((state) => state.blockers.includes('Blocked: Not published'))
    .map((state) => state.match)
);

const unpublishedCategoryIds = computed(() =>
  [...new Set(unpublishedPendingMatches.value.map((match) => match.categoryId))]
);

/**
 * How many matches the publish will time (R-08): every draft match of those categories, later rounds included, not
 * only the ones waiting for a court. The server publishes the whole category draft.
 */
const publishDraftCount = computed(() => {
  const categoryIds = new Set(unpublishedCategoryIds.value);
  return matches.value.filter((match) => categoryIds.has(match.categoryId) && getMatchScheduleState(match) === 'draft').length;
});

/** Every waiting match is blocked only because its time is not published. */
const queueAllNeedPublish = computed(() =>
  unpublishedPendingMatches.value.length > 0
  && unpublishedPendingMatches.value.length === pendingMatchAssignmentStates.value.length
);

/** A draft exists for every waiting match: publish after a confirm. Otherwise open the schedule dialog. */
function requestPublishSchedule(): void {
  const waiting = unpublishedPendingMatches.value;
  if (waiting.length > 0 && waiting.every((match) => Boolean(getMatchScheduleTime(match)))) {
    closeDialog('selectMatchForCourt');
    showPublishScheduleConfirm.value = true;
    return;
  }
  closeDialog('selectMatchForCourt');
  autoScheduleInitialCategoryIds.value = unpublishedCategoryIds.value;
  openDialog('autoSchedule');
}

async function confirmPublishSchedule(): Promise<void> {
  publishScheduleLoading.value = true;
  try {
    const { publishedCount } = await scheduleStore.publishSchedule(tournamentId.value, unpublishedCategoryIds.value);
    notificationStore.showToast('success', `Schedule published for ${publishedCount} matches.`);
    showPublishScheduleConfirm.value = false;
  } catch (error) {
    logger.error('Failed to publish schedule from Match Control:', error);
    const reason = error instanceof Error && error.message ? ` ${error.message}` : '';
    notificationStore.showToast('error', `Schedule not published.${reason}`);
  } finally {
    publishScheduleLoading.value = false;
  }
}

watch(() => isDialogOpen('autoSchedule'), (open) => {
  if (!open) {
    selectedCategoryIds.value = [];
    autoScheduleResult.value = null;
  }
});

watch(showAssignCourtDialog, (open) => {
  if (!open) {
    assignIgnoreCheckInGate.value = false;
  }
});

watch(showReleaseDialog, (open) => {
  if (!open) {
    releaseTargetMatch.value = null;
    releaseScoreHandling.value = 'keep';
    releaseHoldMatch.value = true;
  }
});

const releaseHasInProgressScores = computed(() =>
  releaseTargetMatch.value?.status === 'in_progress' &&
  Array.isArray(releaseTargetMatch.value.scores) &&
  releaseTargetMatch.value.scores.length > 0
);

watch(
  () => route.query.category,
  (queryCategory) => {
    const value = Array.isArray(queryCategory) ? queryCategory[0] : queryCategory;
    selectedCategory.value = typeof value === 'string' && value.trim() ? value : 'all';
  },
  { immediate: true }
);

const pendingMatches = computed(() => {
  let result = matches.value.filter(
    (m) => (m.status === 'ready' || m.status === 'scheduled') &&
           m.participant1Id && m.participant2Id &&
           !m.courtId
  );
  if (selectedCategory.value !== 'all') {
    result = result.filter((m) => m.categoryId === selectedCategory.value);
  }
  return result.sort((a, b) => {
    const aTime = (a.plannedStartAt ?? a.scheduledTime)?.getTime() ?? Infinity;
    const bTime = (b.plannedStartAt ?? b.scheduledTime)?.getTime() ?? Infinity;
    if (aTime !== bTime) return aTime - bTime;
    return a.round - b.round || a.matchNumber - b.matchNumber;
  });
});

interface AssignmentGateSummary {
  blocked: number;
  blockedByCheckIn: number;
  blockedBySchedule: number;
  blockedByPublish: number;
}

interface AutoAssignDecisionAlert {
  title: string;
  message: string;
  severity: 'info' | 'warning';
}

interface PendingMatchAssignmentState {
  match: Match;
  blockers: string[];
  isAssignable: boolean;
  isDue: boolean;
}

const pendingMatchAssignmentStates = computed<PendingMatchAssignmentState[]>(() => {
  const now = Date.now();
  const dueThreshold = now + autoAssignDueWindowMs.value;

  return pendingMatches.value.map((match) => {
    const blockers = getMatchAssignBlockers(match);
    const plannedTime = getMatchScheduleTime(match);
    return {
      match,
      blockers,
      isAssignable: blockers.length === 0,
      isDue: Boolean(plannedTime && plannedTime.getTime() <= dueThreshold),
    };
  });
});

const assignablePendingMatches = computed(() =>
  pendingMatchAssignmentStates.value
    .filter((state) => state.isAssignable)
    .map((state) => state.match)
);

const blockedPendingMatches = computed(() =>
  pendingMatchAssignmentStates.value
    .filter((state) => !state.isAssignable)
);


const categoryFilterOptions = computed(() => [
  { title: 'All Categories', value: 'all' },
  ...categories.value.map((category) => ({ title: category.name, value: category.id })),
]);

const availableCourts = computed(() =>
  courts.value.filter((c) => c.status === 'available')
);

const courtsInUse = computed(() =>
  courts.value.filter((c) => c.status === 'in_use')
);

const allReadyMatches = computed(() =>
  matches.value.filter((m) => m.status === 'ready')
);

const allInProgressMatches = computed(() =>
  matches.value.filter((m) => m.status === 'in_progress')
);

const allCompletedMatches = computed(() =>
  matches.value.filter((m) => m.status === 'completed' || m.status === 'walkover')
);

const allScheduledWithCourtMatches = computed(() =>
  matches.value.filter((m) => (m.status === 'scheduled' || m.status === 'ready') && m.courtId)
);

const allPendingMatches = computed(() =>
  matches.value.filter((m) => (m.status === 'ready' || m.status === 'scheduled') && !m.courtId)
);

const stats = computed(() => ({
  total: matches.value.length,
  pending: allPendingMatches.value.length,
  scheduled: allScheduledWithCourtMatches.value.length,
  ready: allReadyMatches.value.length,
  inProgress: allInProgressMatches.value.length,
  completed: allCompletedMatches.value.length,
  totalCourts: courts.value.length,
  courtsInUse: courtsInUse.value.length,
}));

const completionPercent = computed(() => {
  if (!stats.value.total) return 0;
  return Math.round((stats.value.completed / stats.value.total) * 100);
});

const tournamentHealth = computed(() => {
  const { inProgress, totalCourts, courtsInUse, pending } = stats.value;
  const courtsAvailable = totalCourts - courtsInUse;

  if (inProgress === 0 && pending === 0) {
    return { label: 'Idle', color: 'default', icon: 'mdi-circle-outline' };
  }
  if (courtsAvailable === 0 && inProgress > 0) {
    return { label: 'Healthy', color: 'success', icon: 'mdi-check-circle' };
  }
  if (pending > 8 && courtsAvailable > 0) {
    return { label: 'Backlog', color: 'error', icon: 'mdi-alert-circle' };
  }
  if (pending > 3 && courtsAvailable > 0) {
    return { label: 'Queue Building', color: 'warning', icon: 'mdi-alert' };
  }
  return { label: 'Healthy', color: 'success', icon: 'mdi-check-circle' };
});

const healthTooltip = computed(() => {
  const { label } = tournamentHealth.value;
  const blocked = stats.value.pending - assignablePendingMatches.value.length;

  if (label === 'Backlog') {
    if (blocked > 0 && assignablePendingMatches.value.length === 0) {
      return `${stats.value.pending} matches waiting - all blocked (players not checked in). Go to Check-in to mark players as present, or use "Assign Anyway (Admin)" from a match row's dropdown.`;
    }
    return `${stats.value.pending} matches ready to play but courts are idle. Assign matches to courts to keep pace.`;
  }
  if (label === 'Queue Building') {
    return `Queue is growing (${stats.value.pending} waiting). Assign matches to available courts.`;
  }
  if (label === 'Healthy') return 'Good flow - courts are active and matches are progressing.';
  if (label === 'Idle') return 'No matches are currently queued or in progress.';
  return '';
});

/** Auto-assign waits for the repair: it claims the people of matches placed before person claims existed (slice 2a). */
const floorRepaired = ref(false);
const repairFloor = async (): Promise<void> => {
  try {
    await courtQueueStore.checkAndFixConsistency(tournamentId.value);
  } finally {
    floorRepaired.value = true;
  }
};

// Slice 2 court board: drives the court cards and the waiting queue once the floor repair is done (PR 331 order).
const {
  courts: boardCourts,
  waiting: boardWaiting,
  callableCourts,
  loaded: boardLoaded,
  callMatch,
  replaceCall,
  undoCall,
  startCalled,
  isBusy: isBoardBusy,
} = useCourtBoard(tournamentId, floorRepaired);
const canOverrideBlockers = computed(() => authStore.canManageTournament(tournamentId.value, tournament.value?.orgId));
const callPicker = ref<{ courtId: string; mode: 'call' | 'replace'; excludeMatchId: string | null } | null>(null);
const openCallPicker = (courtId: string, mode: 'call' | 'replace', excludeMatchId: string | null = null): void => {
  callPicker.value = { courtId, mode, excludeMatchId };
};
const onCallPicked = (matchId: string): void => {
  const picker = callPicker.value;
  if (!picker) return;
  void (picker.mode === 'replace' ? replaceCall(picker.courtId, matchId) : callMatch(picker.courtId, matchId));
};

onMounted(async () => {
  void repairFloor();
  await tournamentStore.fetchTournament(tournamentId.value);
  // Eagerly fetch all matches so the "All Matches" view is populated immediately,
  // before the real-time subscription's first snapshot arrives.
  await matchStore.fetchMatches(tournamentId.value);
  tournamentStore.subscribeTournament(tournamentId.value);
  registrationStore.subscribeRegistrations(tournamentId.value);
  registrationStore.subscribePlayers(tournamentId.value);
});

onUnmounted(() => {
  tournamentStore.unsubscribeAll();
  if (selectedCategory.value !== 'all') matchStore.unsubscribeCategoryMatches(selectedCategory.value);
  matchStore.unsubscribeAll();
});

watch(
  selectedCategory,
  (newVal, oldVal) => {
    if (!tournamentId.value) return;
    if (oldVal && oldVal !== 'all') {
      matchStore.unsubscribeCategoryMatches(oldVal);
    } else if (oldVal === 'all') {
      matchStore.unsubscribeAll();
    }

    if (newVal === 'all') {
      matchStore.subscribeAllMatches(tournamentId.value);
    } else if (newVal) {
      matchStore.subscribeCategoryMatches(tournamentId.value, newVal);
    }
  },
  { immediate: true }
);

watch(
  matches,
  (currentMatches) => {
    const categoryIdsWithLevels = [...new Set(
      currentMatches
        .filter((match) => Boolean(match.levelId))
        .map((match) => match.categoryId)
    )];

    for (const categoryId of categoryIdsWithLevels) {
      if (!categoryLevels.value[categoryId]) {
        void refreshCategoryLevels(categoryId);
      }
    }
  },
  { immediate: true }
);

function getCategoryName(categoryId: string): string {
  const category = categories.value.find((c) => c.id === categoryId);
  return category?.name || 'Unknown';
}

function toReadableLevelLabel(levelId: string): string {
  return levelId
    .replace(/^level-/i, 'Level ')
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (character) => character.toUpperCase());
}

async function refreshCategoryLevels(categoryId: string): Promise<void> {
  if (categoryLevels.value[categoryId]) return;

  try {
    const levels = await tournamentStore.fetchCategoryLevels(tournamentId.value, categoryId);
    categoryLevels.value = {
      ...categoryLevels.value,
      [categoryId]: levels,
    };
  } catch (error) {
    logger.error('Failed to fetch category levels for match control:', error);
  }
}

const displayCodeMap = computed<Map<string, string>>(() =>
  buildDisplayCodeMap(matches.value, getCategoryName)
);

function getDisplayCode(match: Match): string {
  return displayCodeMap.value.get(buildGlobalMatchKey(match)) ?? `M${match.matchNumber}`;
}

function getMatchScopeLabel(match: Match): string | null {
  if (!match.levelId) return null;

  const levelDefinition = categoryLevels.value[match.categoryId]?.find((level) => level.id === match.levelId);
  return levelDefinition?.name?.trim() || toReadableLevelLabel(match.levelId);
}

function getMatchScheduleTime(match: Match): Date | undefined {
  return match.plannedStartAt ?? match.scheduledTime;
}

function getMatchScheduleState(match: Match): 'published' | 'draft' | 'not_scheduled' {
  if (match.scheduleStatus === 'published' || match.publishedAt) return 'published';
  if (getMatchScheduleTime(match)) return 'draft';
  return 'not_scheduled';
}

function hasAssignmentEligibleStatus(match: Match): boolean {
  return match.status === 'scheduled' || match.status === 'ready';
}

function isRegistrationCheckedIn(registrationId: string | undefined): boolean {
  if (!registrationId) return false;
  const registration = registrationsById.value.get(registrationId);
  if (!registration) return false;
  return registration.status === 'checked_in' || registration.isCheckedIn === true;
}

function areMatchParticipantsCheckedIn(match: Match): boolean {
  return (
    isRegistrationCheckedIn(match.participant1Id) &&
    isRegistrationCheckedIn(match.participant2Id)
  );
}

function getMatchAssignBlockers(match: Match, allowAdminCheckInOverride = false): string[] {
  const blockers: string[] = [];
  if (!getMatchScheduleTime(match)) {
    blockers.push('Blocked: Not scheduled');
  }

  if (getMatchScheduleState(match) !== 'published') {
    blockers.push('Blocked: Not published');
  }

  if (!areMatchParticipantsCheckedIn(match)) {
    if (!(allowAdminCheckInOverride && isAdmin.value)) {
      blockers.push('Blocked: Players not checked-in');
    }
  }

  return blockers;
}

function getMatchAssignBlockersText(match: Match, allowAdminCheckInOverride = false): string {
  return getMatchAssignBlockers(match, allowAdminCheckInOverride).join(' • ');
}

function getQueueBlockedReason(match: Match): string {
  const blockers = getMatchAssignBlockers(match);
  if (blockers.length === 0) return '';

  const reasons: string[] = [];

  if (blockers.includes('Blocked: Players not checked-in')) {
    reasons.push('Waiting for check-in');
  }
  // One short reason: a missing or unpublished time both mean "Needs a published time".
  if (blockers.includes('Blocked: Not published') || blockers.includes('Blocked: Not scheduled')) {
    reasons.push('Needs a published time');
  }

  return reasons.length > 0
    ? reasons.join(' • ')
    : blockers[0].replace(/^Blocked:\s*/, '');
}

function canAssignCourtToMatch(match: Match, allowAdminCheckInOverride = false): boolean {
  if (match.courtId) return false;
  if (!hasAssignmentEligibleStatus(match)) return false;
  return getMatchAssignBlockers(match, allowAdminCheckInOverride).length === 0;
}

function openAssignCourtDialog(match: Match, options: { ignoreCheckInGate?: boolean } = {}): void {
  if (!canAssignCourtToMatch(match, Boolean(options.ignoreCheckInGate))) {
    const blockedReason = getMatchAssignBlockersText(match, Boolean(options.ignoreCheckInGate));
    notificationStore.showToast('warning', blockedReason || 'Blocked: This match cannot be assigned');
    return;
  }

  selectedMatch.value = match;
  selectedCourtId.value = null;
  assignIgnoreCheckInGate.value = Boolean(options.ignoreCheckInGate);
  openDialog('assignCourt');
}

const courtToReleaseId = ref<string | null>(null);

async function releaseCourt(courtId: string) {
  const court = courts.value.find(c => c.id === courtId);
  if (!court) return;

  releaseTargetMatch.value = null;
  if (court.currentMatchId) {
    releaseTargetMatch.value = matches.value.find((match) =>
      match.id === court.currentMatchId &&
      (match.status === 'in_progress' || match.status === 'ready' || match.status === 'scheduled')
    ) ?? null;
  }
  // Fallback: find orphaned match that still has courtId pointing here
  // (happens when a previous partial release cleared the court doc but not the match)
  if (!releaseTargetMatch.value) {
    releaseTargetMatch.value = matches.value.find((match) =>
      match.courtId === courtId &&
      (match.status === 'in_progress' || match.status === 'ready' || match.status === 'scheduled')
    ) ?? null;
  }
  releaseScoreHandling.value = 'keep';

  courtToReleaseId.value = courtId;
  openDialog('release');
}

async function confirmReleaseCourt() {
  if (!courtToReleaseId.value) return;

  const courtId = courtToReleaseId.value;
  const court = courts.value.find(c => c.id === courtId);

  closeDialog('release');
  courtToReleaseId.value = null;

  if (!court) return;

  const match = releaseTargetMatch.value;
  const holdAfterRelease = Boolean(match && autoAssignEnabled.value && releaseHoldMatch.value);

  try {
    if (match && holdAfterRelease) {
      // Hold first, so neither this page nor the server auto-assigns the match the moment the court frees up.
      await holdMatch(match.id);
    }
    if (match) {
      const shouldClearInProgressState = match.status === 'in_progress' && releaseScoreHandling.value === 'clear';
      // Releasing a court only frees the court (R-04): the match keeps its published time, so Resume can put it
      // back on a court without publishing the schedule again. A match that has not started leaves its court; a
      // started one is taken off by the court release.
      if (match.status === 'ready' || match.status === 'scheduled') {
        await courtQueueStore.unassignMatchCourt(tournamentId.value, match.id);
      } else {
        await tournamentStore.releaseCourtManual(tournamentId.value, court.id);
      }
      notificationStore.showToast(
        'success',
        holdAfterRelease
          ? `${court.name} released. ${getDisplayCode(match)} is on hold.`
          : shouldClearInProgressState
            ? 'Court released, scores cleared, and match moved to ready queue'
            : 'Court released and match moved to ready queue'
      );
      releaseTargetMatch.value = null;
      return;
    }

    await tournamentStore.releaseCourtManual(tournamentId.value, courtId);
    notificationStore.showToast('success', 'Court released manually');
    releaseTargetMatch.value = null;
  } catch (error) {
    logger.error('Failed to release court:', error);
    notificationStore.showToast('error', 'Failed to release court');
  }
}

function openAssignCourtDialogForCourt(courtId: string): void {
  selectedCourtId.value = courtId;
  openDialog('selectMatchForCourt');
}

function findMatchByRef(ref: QueueMatchRef): Match | undefined {
  return matches.value.find(
    (m) =>
      m.id === ref.matchId &&
      m.categoryId === ref.categoryId &&
      (m.levelId || null) === (ref.levelId || null)
  );
}

function selectMatchFromQueue(ref: QueueMatchRef): void {
  const match = findMatchByRef(ref);
  if (match) selectedMatch.value = match;
}

function openAssignCourtDialogFromQueue(ref: QueueMatchRef): void {
  const match = findMatchByRef(ref);
  if (match) openAssignCourtDialog(match);
}



function openScoreDialog(match: Match): void {
  openManualScoreDialog(match);
}

function openManualScoreDialog(match: Match): void {
  if (!match.participant1Id || !match.participant2Id) {
    logger.error('[openManualScoreDialog] Match missing participants:', match.id);
    notificationStore.showToast(
      'error',
      `Cannot score match: ${getMatchDisplayName(match)}. Both players must be assigned first.`
    );
    return;
  }
  selectedMatch.value = match;
  openDialog('score');
}

const resettingSchedule = ref(false);

async function confirmResetSchedule(): Promise<void> {
  closeDialog('reset');
  const categoryIdsToReset = selectedCategoryIds.value;

  resettingSchedule.value = true;
  try {
    const result = await scheduleStore.resetScheduleForCategory(
      tournamentId.value,
      categoryIdsToReset
    );

    if (result.resetCount === 0) {
      notificationStore.showToast('info', 'No matches to reset');
    } else {
      let message = `Reset ${result.resetCount} match(es)`;
      if (result.skippedCount > 0) {
        message += ` (${result.skippedCount} in-progress/completed skipped)`;
      }
      if (result.releasedCourts.length > 0) {
        message += `. Released: ${result.releasedCourts.join(', ')}`;
      }
      notificationStore.showToast('success', message);
    }
  } catch (error) {
    logger.error('Reset schedule error:', error);
    notificationStore.showToast('error', 'Failed to reset schedule');
  } finally {
    resettingSchedule.value = false;
  }
}

const autoAssignEnabled = ref(true);

/** Matches the organizer put on hold: auto-assign (here and on the server) skips them until resumed. */
const heldMatchIds = computed<Set<string>>(
  () => new Set(tournament.value?.settings?.autoAssignHeldMatchIds ?? [])
);

const autoAssignableDueMatches = computed(() => {
  return pendingMatchAssignmentStates.value
    .filter((state) => state.isAssignable && state.isDue && !heldMatchIds.value.has(state.match.id))
    .map((state) => state.match);
});

async function saveHeldMatchIds(ids: string[]): Promise<void> {
  // Keep the list short: only matches that have not finished stay on hold.
  const open = new Set(
    matches.value.filter((m) => m.status !== 'completed' && m.status !== 'walkover' && m.status !== 'cancelled').map((m) => m.id)
  );
  const settings = {
    ...(tournament.value?.settings ?? {}),
    autoAssignHeldMatchIds: ids.filter((id) => open.has(id)),
  } as TournamentSettings;
  await tournamentStore.updateTournament(tournamentId.value, { settings });
}

async function holdMatch(matchId: string): Promise<void> {
  if (heldMatchIds.value.has(matchId)) return;
  await saveHeldMatchIds([...heldMatchIds.value, matchId]);
}

async function resumeMatch(ref: QueueMatchRef): Promise<void> {
  try {
    await saveHeldMatchIds([...heldMatchIds.value].filter((id) => id !== ref.matchId));
    const match = findMatchByRef(ref);
    notificationStore.showToast('success', `${match ? getDisplayCode(match) : 'Match'} is back in the queue`);
  } catch (error) {
    logger.error('Failed to resume held match:', error);
    notificationStore.showToast('error', 'Could not resume the match');
  }
}

// One assignment request per match: a request in flight blocks the next one, and a match that already got a
// request at its current version is not sent again (the reactive sources fire several times on load).
let autoAssignInFlight = false;
const autoAssignAttempted = new Set<string>();
const autoAssignAttemptKey = (match: Match): string => `${match.id}:${match.version ?? ''}`;

const dueBlockedMatches = computed(() =>
  pendingMatchAssignmentStates.value
    .filter((state) => !state.isAssignable && state.isDue)
);

const assignmentGateSummary = computed<AssignmentGateSummary>(() => {
  const summary: AssignmentGateSummary = {
    blocked: blockedPendingMatches.value.length,
    blockedByCheckIn: 0,
    blockedBySchedule: 0,
    blockedByPublish: 0,
  };

  for (const state of blockedPendingMatches.value) {
    if (state.blockers.includes('Blocked: Players not checked-in')) summary.blockedByCheckIn += 1;
    if (state.blockers.includes('Blocked: Not scheduled')) summary.blockedBySchedule += 1;
    if (state.blockers.includes('Blocked: Not published')) summary.blockedByPublish += 1;
  }

  return summary;
});

const lastAutoAssignSkipSignature = ref<string | null>(null);
const recentAutoAssignDecision = ref<AutoAssignDecisionAlert | null>(null);

watch(() => tournament.value?.settings, (settings) => {
  if (settings && typeof settings.autoAssignEnabled !== 'undefined') {
    autoAssignEnabled.value = settings.autoAssignEnabled;
  }
}, { immediate: true });

watch(
  [() => autoAssignEnabled.value, () => availableCourts.value, () => autoAssignableDueMatches.value, () => floorRepaired.value],
  async ([isEnabled, freeCourts, dueMatches, repaired]) => {
    if (!repaired || !isEnabled || freeCourts.length === 0 || dueMatches.length === 0) return;
    if (autoAssignInFlight) return;

    const candidates = (dueMatches as Match[]).filter((candidate) => !autoAssignAttempted.has(autoAssignAttemptKey(candidate)));
    if (candidates.length === 0) return;
    autoAssignInFlight = true;
    // The server decides what blocks a match (people on other courts, rest, check-in): pick only a match the court
    // board lists as waiting with no blocker (slice 2a). Without the board, assign nothing this round.
    let unblocked: Set<string>;
    try {
      const board = await courtQueueStore.fetchCourtBoard(tournamentId.value);
      unblocked = new Set(board.waiting.filter((w) => w.blockers.length === 0).map((w) => w.match.id));
    } catch (error) {
      logger.warn('[AutoAssign] Court board unavailable; skipping this round:', error);
      autoAssignInFlight = false;
      return;
    }
    const match = candidates.find((candidate) => unblocked.has(candidate.id));
    if (!match) {
      autoAssignInFlight = false;
      return;
    }

    const court = freeCourts[0];
    const matchTime = getMatchScheduleTime(match)?.getTime() ?? Number.POSITIVE_INFINITY;
    const skippedDueMatches = dueBlockedMatches.value.filter((state) => {
      const blockedTime = getMatchScheduleTime(state.match)?.getTime() ?? Number.POSITIVE_INFINITY;
      return blockedTime <= matchTime;
    });

    if (skippedDueMatches.length > 0) {
      const skipped = skippedDueMatches[0];
      const skippedMessage = `Skipped ${getDisplayCode(skipped.match)}: ${getQueueBlockedReason(skipped.match)}`;
      const decisionMessage = `${skippedMessage}. Auto-assigned ${getDisplayCode(match)} to ${court.name}.`;
      const signature = `${skipped.match.categoryId}:${skipped.match.levelId ?? 'base'}:${skipped.match.id}:${court.id}:${skippedMessage}`;
      if (lastAutoAssignSkipSignature.value !== signature) {
        lastAutoAssignSkipSignature.value = signature;
        recentAutoAssignDecision.value = {
          title: 'Auto-assign skipped blocked match',
          message: decisionMessage,
          severity: 'warning',
        };
        notificationStore.showToast(
          'warning',
          decisionMessage
        );
      }
    } else {
      lastAutoAssignSkipSignature.value = null;
    }

    autoAssignAttempted.add(autoAssignAttemptKey(match));
    try {
      await courtQueueStore.assignCourt(
        tournamentId.value,
        match.id,
        court.id,
        match.categoryId,
        match.levelId,
        { quietConflicts: true }
      );
      notificationStore.showToast('success', `Auto-assigned to ${court.name}`);
    } catch (error) {
      // Another desk took the court or a player first: a normal skip, the next round picks again.
      if (isApiError(error) && (error.status === 409 || error.status === 412)) logger.info('[AutoAssign] Lost the race; skipped:', error.code);
      else logger.error('[AutoAssign] Failed to assign match:', error);
    } finally {
      autoAssignInFlight = false;
    }
  },
  { deep: true, immediate: true }
);

const showConsistencyDialog = ref(false);


async function confirmConsistencyCheck() {
  showConsistencyDialog.value = false;
  try {
    await courtQueueStore.checkAndFixConsistency(tournamentId.value);
    notificationStore.showToast('success', 'Data consistency check completed');
  } catch (error) {
    logger.error('Consistency check failed:', error);
    notificationStore.showToast('error', 'Failed to run consistency check');
  }
}

async function toggleAutoAssign(enabled: boolean): Promise<void> {
  autoAssignEnabled.value = enabled;
  const settings = { ...(tournament.value?.settings ?? {}), autoAssignEnabled: enabled } as TournamentSettings;
  try {
    await tournamentStore.updateTournament(tournamentId.value, { settings });
  } catch (error) {
    // The store already toasts the failure; put the switch back.
    autoAssignEnabled.value = !enabled;
    logger.error('Failed to save auto-assign setting:', error);
  }
}

// StateBanner confirms every state change (StateChangeDialog, with the unfinished-match warning) before emitting.
const { advanceState, transitionTo, getNextState, transitioning } = useTournamentStateAdvance(tournamentId);

</script>

<template>
  <div class="match-control-container h-100 d-flex flex-column bg-background">
    <StateBanner
      v-if="tournament"
      :state="tournament.state || 'DRAFT'"
      :next-state="getNextState(tournament.state || 'DRAFT')"
      :is-admin="isAdmin"
      :tournament-id="tournamentId"
      :transition-loading="transitioning"
      :live-stats="{
        inProgress: stats.inProgress,
        remaining: stats.total - stats.completed - stats.inProgress,
        courtsFree: stats.totalCourts - stats.courtsInUse,
        completed: stats.completed,
        total: stats.total
      }"
      @advance="advanceState"
      @unlock="showUnlockDialog = true"
      @revert="transitionTo('LIVE')"
    />

    <v-alert
      v-for="cat in levelGenerationCategories"
      :key="cat.categoryId"
      type="success"
      variant="tonal"
      prominent
      border="start"
      class="mx-2 mt-2"
      closable
    >
      <div class="d-flex align-center flex-wrap ga-2">
        <v-icon class="mr-1">
          mdi-trophy
        </v-icon>
        <div class="flex-grow-1">
          <strong>{{ cat.categoryName }} — all matches complete!</strong>
          <div class="text-caption">
            Go to Categories to create elimination levels.
          </div>
        </div>
        <v-btn
          size="small"
          color="success"
          variant="elevated"
          prepend-icon="mdi-layers-triple"
          @click="router.push(`/tournaments/${tournamentId}/categories`)"
        >
          Go to Categories
        </v-btn>
      </div>
    </v-alert>

    <div class="mc-toolbar">
      <v-btn
        icon="mdi-arrow-left"
        variant="text"
        size="small"
        aria-label="Back to tournament dashboard"
        @click="router.push(`/tournaments/${tournamentId}`)"
      />
      <h1 class="mc-toolbar__title text-subtitle-1 font-weight-bold ma-0">
        Match Control
      </h1>
      <span class="mc-toolbar__sub hidden-sm-and-down">{{ tournament?.name }}</span>

      <v-spacer />

      <v-tooltip
        :text="healthTooltip"
        location="bottom"
        max-width="320"
      >
        <template #activator="{ props: tooltipProps }">
          <v-chip
            v-bind="tooltipProps"
            :color="tournamentHealth.color"
            size="small"
            variant="tonal"
            class="mc-health-chip hidden-sm-and-down"
            :prepend-icon="tournamentHealth.icon"
          >
            {{ tournamentHealth.label }}
            <span
              class="ml-1 text-caption"
              style="opacity: 0.7"
            >{{ stats.courtsInUse }}/{{ stats.totalCourts }}</span>
          </v-chip>
        </template>
      </v-tooltip>

      <div
        style="width: 180px"
        class="mr-2"
      >
        <v-select
          v-model="selectedCategory"
          :items="categoryFilterOptions"
          item-title="title"
          item-value="value"
          density="compact"
          variant="outlined"
          hide-details
          bg-color="surface"
          prepend-inner-icon="mdi-filter-variant"
          label="Category"
          class="category-select"
        />
      </div>

      <v-btn
        :to="{ name: 'schedule-planner', params: { tournamentId } }"
        variant="tonal"
        density="compact"
        prepend-icon="mdi-calendar-edit"
        aria-label="Open the schedule planner"
        data-testid="open-schedule-planner"
      >
        <span class="hidden-sm-and-down">Planner</span>
      </v-btn>
    </div>

    <!-- Progress strip -->
    <div class="mc-progress-strip">
      <span class="mc-progress-strip__label">{{ stats.completed }}/{{ stats.total }} complete</span>
      <div class="mc-progress-strip__track-wrap">
        <v-progress-linear
          :model-value="completionPercent"
          color="success"
          bg-color="#e2e8f0"
          rounded
          height="5"
        />
      </div>
      <span class="mc-progress-strip__pct">{{ completionPercent }}%</span>
    </div>

    <!-- Stat bar -->
    <div class="mc-stat-bar">
      <div class="mc-stat-bar__cell">
        <div class="mc-stat-bar__num">
          {{ stats.totalCourts }}
        </div>
        <div class="mc-stat-bar__label">
          Courts
        </div>
      </div>
      <div class="mc-stat-bar__cell mc-stat-bar__cell--orange">
        <div class="mc-stat-bar__num">
          {{ stats.inProgress }}
        </div>
        <div class="mc-stat-bar__label">
          Live Now
        </div>
      </div>
      <div class="mc-stat-bar__cell mc-stat-bar__cell--green">
        <div class="mc-stat-bar__num">
          {{ availableCourts.length }}
        </div>
        <div class="mc-stat-bar__label">
          Free Courts
        </div>
      </div>
      <div class="mc-stat-bar__cell mc-stat-bar__cell--blue">
        <div class="mc-stat-bar__num">
          {{ pendingMatches.length }}
        </div>
        <div class="mc-stat-bar__label">
          In Queue
        </div>
      </div>
      <div class="mc-stat-bar__cell mc-stat-bar__cell--slate">
        <div class="mc-stat-bar__num">
          {{ completionPercent }}<span class="mc-stat-bar__unit">%</span>
        </div>
        <div class="mc-stat-bar__label">
          Complete
        </div>
      </div>
    </div>

    <div class="flex-grow-1 overflow-hidden">
      <div class="fill-height d-flex flex-column">
        <!-- Command strip: auto-assign toggle + re-schedule -->
        <div class="mc-command-strip">
          <v-switch
            :model-value="autoAssignEnabled"
            density="compact"
            hide-details
            inset
            color="primary"
            label="Auto-assign"
            @update:model-value="toggleAutoAssign(!!$event)"
          />
          <v-spacer />
          <v-btn
            variant="flat"
            size="small"
            color="primary"
            prepend-icon="mdi-calendar-clock"
            class="mc-reschedule-btn"
            @click="openAutoScheduleDialog"
          >
            {{ hasPublishedSchedule ? 'Re-schedule' : 'Schedule' }}
          </v-btn>
        </div>

        <!-- Body: courts left + sidebar right -->
        <div class="mc-body flex-grow-1 overflow-y-auto">
          <!-- Courts panel -->
          <div class="mc-panel mc-panel--courts">
            <div class="mc-panel__header">
              <v-icon
                size="18"
                color="primary"
                class="mr-2"
              >
                mdi-badminton
              </v-icon>
              <span class="mc-panel__title">Courts</span>
              <v-spacer />
              <v-chip
                size="x-small"
                variant="tonal"
                color="success"
                class="mr-1"
              >
                {{ availableCourts.length }} Free
              </v-chip>
              <v-chip
                size="x-small"
                variant="tonal"
                color="primary"
              >
                {{ courtsInUse.length }} In Use
              </v-chip>
            </div>
            <div class="mc-panel__body">
              <court-grid
                :courts="courts"
                :matches="matches"
                :get-category-name="getCategoryName"
                :board="boardLoaded ? boardCourts : null"
                :is-busy="isBoardBusy"
                @assign="openAssignCourtDialogForCourt"
                @score="openScoreDialog"
                @release="releaseCourt"
                @call="(courtId) => openCallPicker(courtId, 'call')"
                @undo-call="(courtId, match) => undoCall(courtId, match)"
                @replace-call="(courtId, match) => openCallPicker(courtId, 'replace', match.id)"
                @start="(courtId, match) => startCalled(courtId, match)"
              >
                <!-- Phone: the Ready Queue sits above the free-court list -->
                <template #before-free>
                  <div class="mc-panel mc-panel--queue-phone mx-3 mb-3">
                    <ready-queue
                      :matches="pendingMatches"
                      :categories="categories"
                      :get-participant-name="getParticipantName"
                      :get-category-name="getCategoryName"
                      :enable-assign="true"
                      :can-assign-match="canAssignCourtToMatch"
                      :get-assign-blocked-reason="getQueueBlockedReason"
                      :held-match-ids="heldMatchIds"
                      :all-blocked-by-publish="queueAllNeedPublish"
                      :waiting="boardLoaded ? boardWaiting : null"
                      :callable-courts="callableCourts"
                      :can-override="canOverrideBlockers"
                      :is-busy="isBoardBusy"
                      @call="(req) => callMatch(req.courtId, req.matchId, req.overrideReason)"
                      @select="selectMatchFromQueue"
                      @assign="openAssignCourtDialogFromQueue"
                      @resume="resumeMatch"
                      @publish-schedule="requestPublishSchedule"
                    />
                  </div>
                </template>
              </court-grid>
            </div>
          </div>

          <!-- Sidebar: queue + alerts -->
          <div class="mc-sidebar">
            <div
              v-if="!xs"
              class="mc-panel mc-panel--queue"
            >
              <ready-queue
                :matches="pendingMatches"
                :categories="categories"
                :get-participant-name="getParticipantName"
                :get-category-name="getCategoryName"
                :enable-assign="true"
                :can-assign-match="canAssignCourtToMatch"
                :get-assign-blocked-reason="getQueueBlockedReason"
                :held-match-ids="heldMatchIds"
                :all-blocked-by-publish="queueAllNeedPublish"
                :waiting="boardLoaded ? boardWaiting : null"
                :callable-courts="callableCourts"
                :can-override="canOverrideBlockers"
                :is-busy="isBoardBusy"
                @call="(req) => callMatch(req.courtId, req.matchId, req.overrideReason)"
                @select="selectMatchFromQueue"
                @assign="openAssignCourtDialogFromQueue"
                @resume="resumeMatch"
                @publish-schedule="requestPublishSchedule"
              />
            </div>

            <div class="mc-panel mc-panel--alerts">
              <alerts-panel
                :courts="courts"
                :matches="matches"
                :get-participant-name="getParticipantName"
                :get-category-name="getCategoryName"
                :assignment-gate-summary="assignmentGateSummary"
                :recent-auto-assign-decision="recentAutoAssignDecision"
                @assign-to-court="openAssignCourtDialogForCourt"
                @view-match="openScoreDialog"
                @release-court="releaseCourt"
                @publish-schedule="requestPublishSchedule"
                @go-to-check-in="router.push(`/tournaments/${tournamentId}/checkin`)"
              />
            </div>
          </div>
        </div>
      </div>
    </div>

    <AssignCourtDialog
      v-model="showAssignCourtDialog"
      :match="selectedMatch"
      :initial-court-id="selectedCourtId"
      :tournament-id="tournamentId"
      :courts="courts"
      :ignore-check-in-gate="assignIgnoreCheckInGate"
      @assigned="showAssignCourtDialog = false"
    />

    <CallMatchDialog
      :model-value="Boolean(callPicker)"
      :court-name="boardCourts.find((c) => c.court.id === callPicker?.courtId)?.court.name ?? ''"
      :mode="callPicker?.mode ?? 'call'"
      :waiting="boardWaiting"
      :exclude-match-id="callPicker?.excludeMatchId ?? null"
      :get-participant-name="getParticipantName"
      :get-category-name="getCategoryName"
      @update:model-value="(open) => { if (!open) callPicker = null; }"
      @pick="onCallPicked"
    />

    <SelectMatchForCourtDialog
      v-model="showSelectMatchForCourtDialog"
      :court-id="selectedCourtId"
      :court-name="courts.find(c => c.id === selectedCourtId)?.name ?? ''"
      :matches="assignablePendingMatches"
      :tournament-id="tournamentId"
      :get-participant-name="getParticipantName"
      :get-category-name="getCategoryName"
      :get-match-scope-label="getMatchScopeLabel"
      :get-match-display-code="getDisplayCode"
      :unpublished-count="unpublishedPendingMatches.length"
      @assigned="showSelectMatchForCourtDialog = false"
      @publish-schedule="requestPublishSchedule"
    />

    <AutoScheduleDialog
      v-model="showAutoScheduleDialog"
      :tournament-id="tournamentId"
      :categories="categories"
      :courts="courts"
      :initial-category-ids="autoScheduleInitialCategoryIds"
      @scheduled="autoScheduleResult = $event"
    />

    <BaseDialog
      v-model="showPublishScheduleConfirm"
      title="Publish schedule?"
      max-width="480"
      persistent
      @cancel="showPublishScheduleConfirm = false"
    >
      <p class="text-body-1">
        {{ publishDraftCount }} {{ publishDraftCount === 1 ? 'match gets its' : 'matches get their' }} planned time. Players and the public page see them.
      </p>
      <template #actions>
        <v-spacer />
        <v-btn
          variant="text"
          min-height="44"
          :disabled="publishScheduleLoading"
          @click="showPublishScheduleConfirm = false"
        >
          Cancel
        </v-btn>
        <v-btn
          color="primary"
          variant="flat"
          min-height="44"
          :loading="publishScheduleLoading"
          @click="confirmPublishSchedule"
        >
          Publish
        </v-btn>
      </template>
    </BaseDialog>

    <ManualScoreDialog
      v-if="tournament"
      v-model="showManualScoreDialog"
      :match="selectedMatch"
      :tournament-id="tournamentId"
      :tournament="tournament"
      :categories="categories"
      @saved="showManualScoreDialog = false"
    />

    <BaseDialog
      v-model="showReleaseDialog"
      title="Release Court?"
      max-width="400"
      @cancel="showReleaseDialog = false"
    >
      <p
        v-if="releaseTargetMatch?.status === 'in_progress'"
        class="text-body-1"
      >
        This match is on court. Releasing will move it back to the ready queue.
      </p>
      <p
        v-else
        class="text-body-1"
      >
        Are you sure you want to release this court? If a match is currently assigned, it will be unscheduled.
      </p>
      <v-radio-group
        v-if="releaseHasInProgressScores"
        v-model="releaseScoreHandling"
        color="primary"
        hide-details
        class="mt-3"
      >
        <v-radio
          value="keep"
          label="Keep scores and continue later"
        />
        <v-radio
          value="clear"
          label="Clear scores and restart match"
        />
      </v-radio-group>
      <p
        v-if="releaseHasInProgressScores && releaseScoreHandling === 'clear'"
        class="text-caption text-warning mt-2"
      >
        Scores will be removed before this match returns to the ready queue.
      </p>
      <v-checkbox
        v-if="releaseTargetMatch && autoAssignEnabled"
        v-model="releaseHoldMatch"
        color="primary"
        density="comfortable"
        hide-details
        class="mt-2"
        label="Hold this match (do not auto-assign it again)"
      />
      <template #actions>
        <v-spacer />
        <v-btn
          variant="text"
          @click="showReleaseDialog = false"
        >
          Cancel
        </v-btn>
        <v-btn
          color="warning"
          @click="confirmReleaseCourt"
        >
          Release
        </v-btn>
      </template>
    </BaseDialog>

    <BaseDialog
      v-model="showResetDialog"
      title="Reset Schedule?"
      max-width="420"
      @cancel="showResetDialog = false"
    >
      <p class="text-body-1">
        This will unschedule queued/ready matches for selected categories and release assigned courts. In-progress and completed matches are not changed.
      </p>
      <template #actions>
        <v-spacer />
        <v-btn
          variant="text"
          :disabled="resettingSchedule"
          @click="showResetDialog = false"
        >
          Cancel
        </v-btn>
        <v-btn
          color="warning"
          :loading="resettingSchedule"
          @click="confirmResetSchedule"
        >
          Reset
        </v-btn>
      </template>
    </BaseDialog>

    <BaseDialog
      v-model="showConsistencyDialog"
      title="Run Diagnostics?"
      max-width="400"
      @cancel="showConsistencyDialog = false"
    >
      <p class="text-body-1">
        This will scan for and fix data inconsistencies, such as 'Zombie Courts' (courts marked busy but with no match) and double-booked matches.
      </p>
      <template #actions>
        <v-spacer />
        <v-btn
          variant="text"
          @click="showConsistencyDialog = false"
        >
          Cancel
        </v-btn>
        <v-btn
          color="warning"
          @click="confirmConsistencyCheck"
        >
          Run Fix
        </v-btn>
      </template>
    </BaseDialog>
  </div>
</template>

<style lang="scss" scoped>
@use '@/styles/variables.scss' as *;

.text-gradient {
  color: $primary-base;
  display: inline-block;
}

.compact-header {
  position: relative;
  
  .v-btn {
    text-transform: none;
    letter-spacing: 0;
    font-weight: $font-weight-medium;
  }
}

.stat-card {
  height: 100%;
  border: 1px solid rgba($border, 0.5);
  position: relative;
  overflow: hidden;

  .stat-icon-wrapper {
    width: 48px;
    height: 48px;
    border-radius: 12px;
    display: flex;
    align-items: center;
    justify-content: center;
    margin-bottom: 12px;
    transition: transform 0.3s ease;

    .v-icon {
      font-size: 24px;
    }
  }

  &:hover .stat-icon-wrapper {
    transform: scale(1.1) rotate(5deg);
  }

  &.stat-primary {
    .stat-icon-wrapper {
      background: rgba($primary-base, 0.1);
      color: $primary-base;
    }
  }

  &.stat-success {
    border: 1px solid rgba($success, 0.45);
    .stat-icon-wrapper {
      background: rgba($success, 0.1);
      color: $success;
    }
  }

  &.stat-warning {
    border: 1px solid rgba($warning, 0.45);
    .stat-icon-wrapper {
      background: rgba($warning, 0.1);
      color: $warning;
    }
  }

  &.stat-info {
    border: 1px solid rgba($info, 0.45);
    .stat-icon-wrapper {
      background: rgba($info, 0.1);
      color: $info;
    }
  }
  
  &.stat-secondary {
    border: 1px solid rgba($secondary-base, 0.45);
    .stat-icon-wrapper {
      background: rgba($secondary-base, 0.1);
      color: $secondary-base;
    }
  }
}

.text-gradient-primary {
  color: $primary-base;
}

.v-btn {
  text-transform: none !important;
  letter-spacing: 0.3px;
}

.match-control-container {
  height: calc(100vh - 64px); // Adjust based on app header
}

// ── Toolbar (Crisp Command) ───────────────────────────────────────────
.mc-toolbar {
  background: #fff;
  border-bottom: 1px solid #e2e8f0;
  display: flex;
  align-items: center;
  padding: 0 12px;
  height: 50px;
  gap: 8px;
  flex-shrink: 0;

  &__title {
    font-weight: 700;
    font-size: 15px;
    color: #0f172a;
    white-space: nowrap;
  }

  &__sub {
    font-size: 12px;
    color: #64748b;
    margin-left: 4px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
}

.mc-health-chip {
  border-radius: 20px !important;
}

// ── Progress strip ────────────────────────────────────────────────────
.mc-progress-strip {
  background: #fff;
  border-bottom: 1px solid #e2e8f0;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 5px 16px;
  height: 28px;
  flex-shrink: 0;

  &__label {
    font-size: 11px;
    color: #64748b;
    white-space: nowrap;
  }

  &__track-wrap {
    flex: 1 1 auto;
    min-width: 0;
  }

  &__pct {
    font-size: 11px;
    font-weight: 700;
    color: $success;
    min-width: 32px;
    text-align: right;
  }
}

// ── Stat bar ──────────────────────────────────────────────────────────
.mc-stat-bar {
  display: grid;
  grid-template-columns: repeat(5, 1fr);
  background: #fff;
  border-bottom: 1px solid #e2e8f0;
  flex-shrink: 0;

  &__cell {
    padding: 10px 16px;
    border-right: 1px solid #e2e8f0;

    &:last-child { border-right: none; }

    &--orange { background: #fff7ed; }
    &--green  { background: #f0fdf4; }
    &--blue   { background: #eff6ff; }
    &--slate  { background: #f8fafc; }
  }

  &__num {
    font-size: 22px;
    font-weight: 800;
    line-height: 1;
    color: #0f172a;
    font-variant-numeric: tabular-nums;

    .mc-stat-bar__cell--orange & { color: #ea580c; }
    .mc-stat-bar__cell--green  & { color: #16a34a; }
    .mc-stat-bar__cell--blue   & { color: #1d4ed8; }
  }

  &__unit {
    font-size: 15px;
  }

  &__label {
    font-size: 10px;
    color: #475569;
    text-transform: uppercase;
    letter-spacing: 0.6px;
    margin-top: 3px;
  }
}

// ── Command strip ─────────────────────────────────────────────────────
.mc-command-strip {
  background: #fff;
  border-bottom: 1px solid #e2e8f0;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px 16px;
  flex-shrink: 0;
}

.mc-reschedule-btn {
  box-shadow: 0 4px 14px rgba(29, 78, 216, 0.32) !important;
}

// ── Body layout ───────────────────────────────────────────────────────
.mc-body {
  display: grid;
  grid-template-columns: 1fr 420px;
  gap: 12px;
  padding: 12px;
  background: #f1f5f9;
  align-items: stretch;
}

// ── Panels ────────────────────────────────────────────────────────────
.mc-panel {
  background: #fff;
  border-radius: 10px;
  border: 1px solid #e2e8f0;
  overflow: hidden;

  &__header {
    display: flex;
    align-items: center;
    padding: 10px 14px;
    border-bottom: 1px solid #e2e8f0;
    background: #fff;
  }

  &__title {
    font-weight: 700;
    font-size: 13px;
    color: #0f172a;
    flex: 1;
  }

  &__body {
    overflow: auto;
  }

  &--courts {
    display: flex;
    flex-direction: column;
  }

  &--queue {
    flex: 1 1 0;
    min-height: 320px;
  }

  &--alerts {
    flex: 0 0 auto;
  }

  // Phone: the queue is placed between busy courts and free courts; cap it so free courts stay close.
  &--queue-phone {
    max-height: 60vh;
    display: flex;
    flex-direction: column;
  }
}

// ── Sidebar ───────────────────────────────────────────────────────────
.mc-sidebar {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

@media (max-width: 960px) {
  .mc-body {
    grid-template-columns: 1fr;
  }

  .mc-stat-bar {
    grid-template-columns: repeat(3, 1fr);

    &__cell:nth-child(4),
    &__cell:nth-child(5) {
      border-top: 1px solid #e2e8f0;
    }
  }
}

@media (max-width: 600px) {
  .mc-command-strip .v-switch {
    width: 100%;
  }

  .mc-stat-bar {
    grid-template-columns: repeat(2, 1fr);
  }
}

@media (prefers-reduced-motion: reduce) {
  .stat-card {
    transition: none;
  }
}
</style>
