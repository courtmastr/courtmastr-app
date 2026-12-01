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
import { useMatchSlotState } from '@/composables/useMatchSlotState';
import { useMatchDisplay } from '@/composables/useMatchDisplay';
import { useScheduleConflictMessage } from '@/composables/useScheduleConflictMessage';
import { useCategoryStageStatus } from '@/composables/useCategoryStageStatus';
import { useDialogManager } from '@/composables/useDialogManager';
import { useCourtBoard } from '@/features/tournaments/composables/useCourtBoard';
import { isApiError } from '@/services/api';
import AssignCourtDialog from '@/features/tournaments/dialogs/AssignCourtDialog.vue';
import SelectMatchForCourtDialog from '@/features/tournaments/dialogs/SelectMatchForCourtDialog.vue';
import CallMatchDialog from '@/features/tournaments/dialogs/CallMatchDialog.vue';
import ScheduleMatchDialog from '@/features/tournaments/dialogs/ScheduleMatchDialog.vue';
import MoveAnywayDialog from '@/features/tournaments/dialogs/MoveAnywayDialog.vue';
import ManualScoreDialog from '@/features/tournaments/dialogs/ManualScoreDialog.vue';
import ScoreCorrectionDialog from '@/features/scoring/components/ScoreCorrectionDialog.vue';
import { resolveMatchScoringConfig } from '@courtmastr/domain';
import AutoScheduleDialog from '@/features/tournaments/dialogs/AutoScheduleDialog.vue';
import BaseDialog from '@/components/common/BaseDialog.vue';
import FilterBar from '@/components/common/FilterBar.vue';
import CourtGrid from '@/features/tournaments/components/CourtGrid.vue';
import ReadyQueue from '@/features/tournaments/components/ReadyQueue.vue';
import AlertsPanel from '@/features/tournaments/components/AlertsPanel.vue';
import ScheduleGridView from '@/features/tournaments/components/ScheduleGridView.vue';
import { useTournamentStateAdvance } from '@/composables/useTournamentStateAdvance';
import type { Match, LevelDefinition, TournamentSettings } from '@/types';
import StateBanner from '@/features/tournaments/components/StateBanner.vue';
import type { ScheduleResult } from '@/scheduling/types';
import {
  buildScheduleExportRows,
  downloadScheduleAsExcel,
} from '@/features/tournaments/utils/scheduleExport';
import {
  buildDisplayCodeMap,
  buildGlobalMatchKey,
} from '@/features/tournaments/utils/matchDisplayIdentity';
import {
  parseScheduleQueryCategory,
  parseScheduleQueryLayout,
  parseScheduleQueryPublicState,
} from './matchControlScheduleQuery';
import { logger } from '@/utils/logger';
import { toDateTimeLocalValue } from '@/utils/dateTime';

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
const { getSlotLabel } = useMatchSlotState();
const { getMatchDisplayName } = useMatchDisplay();
const { scheduleErrorMessage, overridableConflictMessage } = useScheduleConflictMessage();
const { open: openDialog, close: closeDialog, isOpen: isDialogOpen } = useDialogManager([
  'assignCourt', 'selectMatchForCourt', 'schedule', 'score', 'autoSchedule', 'release', 'reset', 'share'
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
  emergencyScheduleBufferMinutes?: number;
  autoAssignDueWindowMinutes?: number;
}

const scheduleSettings = computed<MatchControlScheduleSettings>(
  () => (tournament.value?.settings ?? {}) as MatchControlScheduleSettings
);
const emergencyScheduleBufferMinutes = computed(() =>
  Math.max(1, Number(scheduleSettings.value.emergencyScheduleBufferMinutes ?? scheduleSettings.value.bufferMinutes ?? 10))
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
const viewMode = ref<'schedule' | 'command'>('command');

interface QueueMatchRef {
  matchId: string;
  categoryId: string;
  levelId?: string;
}

const scheduleFilters = ref({
  status: 'all' as 'all' | 'scheduled' | 'ready' | 'in_progress' | 'completed' | 'cancelled',
  publicState: 'all' as 'all' | 'published' | 'draft' | 'not_scheduled',
  courtId: 'all' as string,
  searchQuery: '',
  sortBy: 'time' as string,
  sortDesc: false,
});

const scheduleViewMode = ref<'compact' | 'full'>('compact');

const STATUS_COLORS: Record<string, string> = {
  scheduled: 'grey',
  ready: 'warning',
  in_progress: 'info',
  completed: 'success',
  walkover: 'success',
};

function getStatusColor(status: string): string {
  return STATUS_COLORS[status] ?? 'grey';
}

/** A retirement is stored as status walkover with outcome retired (Item 5): it reads "Retired", never "Walkover". */
function getStatusText(match: Pick<Match, 'status' | 'outcome'>): string {
  if (match.status === 'walkover' && match.outcome === 'retired') return 'retired';
  return match.status.replace('_', ' ');
}

/** "21-3, 9-11", with "ret." after the games of a retirement. */
function getScoreLine(match: Pick<Match, 'scores' | 'outcome'>): string {
  const line = (match.scores ?? []).map((s) => `${s.score1}-${s.score2}`).join(', ');
  return match.outcome === 'retired' ? `${line} ret.` : line;
}

const publicStateQuickFilters = [
  { label: 'All', value: 'all' },
  { label: 'Published', value: 'published' },
  { label: 'Draft', value: 'draft' },
  { label: 'Not Scheduled', value: 'not_scheduled' },
] as const;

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
const showSchedulePublishNowDialog = ref(false);
const schedulePublishMatch = ref<Match | null>(null);
const schedulePublishStart = ref('');
const schedulePublishLoading = ref(false);

/** Create a writable computed that syncs a v-model boolean with the dialog manager. */
function dialogModel(name: string): ReturnType<typeof computed<boolean>> {
  return computed<boolean>({
    get: () => isDialogOpen(name),
    set: (value) => { if (value) openDialog(name); else closeDialog(name); },
  });
}

const showAssignCourtDialog = dialogModel('assignCourt');
const showSelectMatchForCourtDialog = dialogModel('selectMatchForCourt');
const showScheduleDialog = dialogModel('schedule');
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

watch(showSchedulePublishNowDialog, (open) => {
  if (!open) {
    schedulePublishMatch.value = null;
    schedulePublishLoading.value = false;
  }
});

const VALID_VIEW_MODES = new Set(['schedule', 'command']);

function resolveViewModeFromQuery(value: unknown): 'schedule' | 'command' | null {
  return typeof value === 'string' && VALID_VIEW_MODES.has(value)
    ? (value as 'schedule' | 'command')
    : null;
}

watch(
  () => route.query.view,
  (queryView) => {
    const resolved = resolveViewModeFromQuery(Array.isArray(queryView) ? queryView[0] : queryView);
    if (resolved && resolved !== viewMode.value) {
      viewMode.value = resolved;
    }
  },
  { immediate: true }
);

watch(viewMode, (mode) => {
  const current = resolveViewModeFromQuery(
    Array.isArray(route.query.view) ? route.query.view[0] : route.query.view
  );
  if (current === mode) return;
  router.replace({
    query: {
      ...route.query,
      view: mode,
    },
  });
});

watch(
  () => route.query.category,
  (queryCategory) => {
    const value = Array.isArray(queryCategory) ? queryCategory[0] : queryCategory;
    selectedCategory.value = parseScheduleQueryCategory(value);
  },
  { immediate: true }
);

watch(
  () => route.query.publicState,
  (queryPublicState) => {
    const value = Array.isArray(queryPublicState) ? queryPublicState[0] : queryPublicState;
    scheduleFilters.value.publicState = parseScheduleQueryPublicState(value);
  },
  { immediate: true }
);

watch(
  () => route.query.scheduleLayout,
  (queryScheduleLayout) => {
    const value = Array.isArray(queryScheduleLayout) ? queryScheduleLayout[0] : queryScheduleLayout;
    scheduleViewMode.value = parseScheduleQueryLayout(value);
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


const filteredMatches = computed(() => {
  let result = [...matches.value];

  if (selectedCategory.value !== 'all') {
    result = result.filter((m) => m.categoryId === selectedCategory.value);
  }
  if (scheduleFilters.value.status !== 'all') {
    result = result.filter((m) => m.status === scheduleFilters.value.status);
  }
  if (scheduleFilters.value.publicState !== 'all') {
    result = result.filter((m) => getMatchScheduleState(m) === scheduleFilters.value.publicState);
  }
  if (scheduleFilters.value.courtId !== 'all') {
    result = result.filter((m) => m.courtId === scheduleFilters.value.courtId);
  }
  if (scheduleFilters.value.searchQuery.trim()) {
    const query = scheduleFilters.value.searchQuery.toLowerCase();
    result = result.filter((m) => {
      const p1Name = getMatchParticipantLabel(m, 'participant1').toLowerCase();
      const p2Name = getMatchParticipantLabel(m, 'participant2').toLowerCase();
      const matchNumber = String(m.matchNumber);
      return p1Name.includes(query) || p2Name.includes(query) || matchNumber.includes(query);
    });
  }

  const { sortBy, sortDesc } = scheduleFilters.value;

  result.sort((a, b) => {
    let comparison = 0;

    switch (sortBy) {
      case 'matchNumber':
        comparison = a.matchNumber - b.matchNumber || a.round - b.round;
        break;
      case 'round':
        comparison = a.round - b.round || a.matchNumber - b.matchNumber;
        break;
      case 'category':
        comparison = getCategoryName(a.categoryId).localeCompare(getCategoryName(b.categoryId));
        break;
      case 'participants': {
        const aName = getMatchParticipantLabel(a, 'participant1');
        const bName = getMatchParticipantLabel(b, 'participant1');
        comparison = aName.localeCompare(bName);
        break;
      }
      case 'court': {
        const aCourt = getCourtName(a.courtId);
        const bCourt = getCourtName(b.courtId);
        comparison = aCourt.localeCompare(bCourt);
        break;
      }
      case 'time': {
        const aTime = getMatchScheduleTime(a)?.getTime();
        const bTime = getMatchScheduleTime(b)?.getTime();
        if (aTime == null && bTime == null) {
          comparison = 0;
        } else if (aTime == null) {
          comparison = 1;
        } else if (bTime == null) {
          comparison = -1;
        } else {
          comparison = aTime - bTime;
        }
        break;
      }
      case 'status':
        comparison = a.status.localeCompare(b.status);
        break;
      default:
        comparison = a.matchNumber - b.matchNumber;
    }

    return sortDesc ? -comparison : comparison;
  });

  return result;
});

const scheduleStatusFilterOptions = [
  { title: 'All Status', value: 'all' },
  { title: 'Scheduled', value: 'scheduled' },
  { title: 'Ready', value: 'ready' },
  { title: 'In Progress', value: 'in_progress' },
  { title: 'Completed', value: 'completed' },
  { title: 'Cancelled', value: 'cancelled' },
];

const categoryFilterOptions = computed(() => [
  { title: 'All Categories', value: 'all' },
  ...categories.value.map((category) => ({ title: category.name, value: category.id })),
]);

const scheduleCourtFilterOptions = computed(() => [
  { title: 'All Courts', value: 'all' },
  ...courts.value.map((court) => ({ title: court.name, value: court.id })),
]);

const scheduleSortOptions = [
  { title: 'Round (Asc)', value: 'round_asc' },
  { title: 'Round (Desc)', value: 'round_desc' },
  { title: 'Match Number (Asc)', value: 'match_number_asc' },
  { title: 'Match Number (Desc)', value: 'match_number_desc' },
  { title: 'Category (A-Z)', value: 'category_asc' },
  { title: 'Participants (A-Z)', value: 'participants_asc' },
  { title: 'Court (A-Z)', value: 'court_asc' },
  { title: 'Scheduled Time (Earliest)', value: 'time_asc' },
  { title: 'Scheduled Time (Latest)', value: 'time_desc' },
  { title: 'Status (A-Z)', value: 'status_asc' },
];

/** Maps "sortBy_direction" combo values to { sortBy, sortDesc } filter state. */
const SORT_VALUE_MAP: Record<string, { sortBy: string; sortDesc: boolean }> = {
  round_asc: { sortBy: 'round', sortDesc: false },
  round_desc: { sortBy: 'round', sortDesc: true },
  match_number_asc: { sortBy: 'matchNumber', sortDesc: false },
  match_number_desc: { sortBy: 'matchNumber', sortDesc: true },
  category_asc: { sortBy: 'category', sortDesc: false },
  participants_asc: { sortBy: 'participants', sortDesc: false },
  court_asc: { sortBy: 'court', sortDesc: false },
  time_asc: { sortBy: 'time', sortDesc: false },
  time_desc: { sortBy: 'time', sortDesc: true },
  status_asc: { sortBy: 'status', sortDesc: false },
};

const scheduleSortValue = computed<string>({
  get: () => {
    const { sortBy, sortDesc } = scheduleFilters.value;
    const suffix = sortDesc ? 'desc' : 'asc';
    const key = sortBy === 'matchNumber' ? `match_number_${suffix}` : `${sortBy}_${suffix}`;
    return key in SORT_VALUE_MAP ? key : 'time_asc';
  },
  set: (value) => {
    const mapped = SORT_VALUE_MAP[value] ?? SORT_VALUE_MAP.time_asc;
    scheduleFilters.value.sortBy = mapped.sortBy;
    scheduleFilters.value.sortDesc = mapped.sortDesc;
  },
});

const hasActiveScheduleFilters = computed(() => (
  selectedCategory.value !== 'all' ||
  scheduleFilters.value.status !== 'all' ||
  scheduleFilters.value.publicState !== 'all' ||
  scheduleFilters.value.courtId !== 'all' ||
  Boolean(scheduleFilters.value.searchQuery.trim()) ||
  scheduleSortValue.value !== 'time_asc'
));

const VALID_MATCH_STATUSES = new Set(['scheduled', 'ready', 'in_progress', 'completed', 'cancelled']);

function updateScheduleStatus(value: string | null): void {
  scheduleFilters.value.status = (value && VALID_MATCH_STATUSES.has(value))
    ? value as typeof scheduleFilters.value.status
    : 'all';
}

function resetScheduleFilters(): void {
  scheduleFilters.value = {
    status: 'all',
    publicState: 'all',
    courtId: 'all',
    searchQuery: '',
    sortBy: 'time',
    sortDesc: false,
  };
}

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

function getCourtName(courtId: string | undefined): string {
  if (!courtId) return '-';
  const court = courts.value.find((c) => c.id === courtId);
  return court?.name || 'Unknown';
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

async function copyMatchId(match: Match): Promise<void> {
  try {
    await navigator.clipboard.writeText(match.id);
    notificationStore.showToast('success', 'Match ID copied');
  } catch (error) {
    logger.error('Failed to copy match ID:', error);
    notificationStore.showToast('error', 'Could not copy the match ID');
  }
}

function getMatchScopeLabel(match: Match): string | null {
  if (!match.levelId) return null;

  const levelDefinition = categoryLevels.value[match.categoryId]?.find((level) => level.id === match.levelId);
  return levelDefinition?.name?.trim() || toReadableLevelLabel(match.levelId);
}

function getBracketCode(match: Match): string {
  if (match.bracketPosition?.bracket === 'losers') return 'LB';
  if (match.bracketPosition?.bracket === 'finals') return 'F';
  return 'WB';
}

function getMatchParticipantLabel(match: Match, slot: 'participant1' | 'participant2'): string {
  return getSlotLabel(match, slot, getParticipantName);
}

function getMatchScheduleTime(match: Match): Date | undefined {
  return match.plannedStartAt ?? match.scheduledTime;
}

function getMatchScheduleState(match: Match): 'published' | 'draft' | 'not_scheduled' {
  if (match.scheduleStatus === 'published' || match.publishedAt) return 'published';
  if (getMatchScheduleTime(match)) return 'draft';
  return 'not_scheduled';
}

const SCHEDULE_STATE_META: Record<string, { label: string; color: string; icon: string }> = {
  published: { label: 'Published', color: 'success', icon: 'mdi-eye-check' },
  draft: { label: 'Draft', color: 'warning', icon: 'mdi-file-document-edit-outline' },
  not_scheduled: { label: 'Not Scheduled', color: 'grey-darken-1', icon: 'mdi-eye-off-outline' },
};

function getMatchScheduleStateLabel(match: Match): string {
  return SCHEDULE_STATE_META[getMatchScheduleState(match)].label;
}

function getMatchScheduleStateColor(match: Match): string {
  return SCHEDULE_STATE_META[getMatchScheduleState(match)].color;
}

function getMatchScheduleStateIcon(match: Match): string {
  return SCHEDULE_STATE_META[getMatchScheduleState(match)].icon;
}

function getMatchParticipantsTooltip(match: Match): string {
  return `${getMatchParticipantLabel(match, 'participant1')} vs ${getMatchParticipantLabel(match, 'participant2')}`;
}

function canScoreMatch(match: Match): boolean {
  return match.status === 'scheduled' || match.status === 'ready' || match.status === 'in_progress';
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

function shouldShowBlockedAssign(match: Match): boolean {
  if (match.courtId) return false;
  if (!hasAssignmentEligibleStatus(match)) return false;
  return !canAssignCourtToMatch(match);
}

function canAdminAssignAnyway(match: Match): boolean {
  if (!isAdmin.value) return false;
  if (match.courtId) return false;
  if (!hasAssignmentEligibleStatus(match)) return false;
  if (canAssignCourtToMatch(match)) return false;

  const blockers = getMatchAssignBlockers(match);
  return blockers.length === 1 && blockers[0] === 'Blocked: Players not checked-in';
}

function openPublicSchedulePage(): void {
  router.push(`/tournaments/${tournamentId.value}/schedule`);
}

function handleExcelExport(): void {
  const rows = buildScheduleExportRows(
    filteredMatches.value,
    (categoryId: string) => getCategoryName(categoryId),
    (registrationId: string | undefined) => getParticipantName(registrationId),
    (courtId: string | undefined) => getCourtName(courtId),
    { allMatches: matches.value },
  );
  downloadScheduleAsExcel(rows, tournament.value?.name ?? 'tournament');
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

function getEmergencyScheduleStartValue(): string {
  return toDateTimeLocalValue(Date.now() + emergencyScheduleBufferMinutes.value * 60_000);
}

function openSchedulePublishNowDialog(match: Match): void {
  schedulePublishMatch.value = match;
  schedulePublishStart.value = getEmergencyScheduleStartValue();
  showSchedulePublishNowDialog.value = true;
}

function setSchedulePublishToDefault(): void {
  schedulePublishStart.value = getEmergencyScheduleStartValue();
}

function canOpenSchedulePublishNow(match: Match): boolean {
  return getMatchScheduleState(match) !== 'published' || !getMatchScheduleTime(match);
}

async function confirmSchedulePublishNow(): Promise<void> {
  if (!schedulePublishMatch.value) return;
  if (!schedulePublishStart.value) {
    notificationStore.showToast('warning', 'Pick a planned start time');
    return;
  }

  const plannedStart = new Date(schedulePublishStart.value);
  if (Number.isNaN(plannedStart.getTime())) {
    notificationStore.showToast('error', 'Invalid planned start time');
    return;
  }

  schedulePublishLoading.value = true;
  try {
    await scheduleStore.saveManualPlannedTime(
      tournamentId.value,
      schedulePublishMatch.value.id,
      plannedStart,
      tournament.value?.settings?.matchDurationMinutes ?? 20,
      false,
      schedulePublishMatch.value.categoryId,
      schedulePublishMatch.value.levelId
    );
    await scheduleStore.publishMatchSchedule(
      tournamentId.value,
      schedulePublishMatch.value.id,
      schedulePublishMatch.value.categoryId,
      schedulePublishMatch.value.levelId,
      authStore.currentUser?.id ?? 'system'
    );
    notificationStore.showToast('success', 'Schedule published for this match');
    showSchedulePublishNowDialog.value = false;
    schedulePublishMatch.value = null;
  } catch (error) {
    logger.error('Failed to schedule and publish match:', error);
    notificationStore.showToast('error', scheduleErrorMessage(error, 'Failed to schedule and publish match'));
  } finally {
    schedulePublishLoading.value = false;
  }
}

interface DragReschedule {
  matchId: string;
  categoryId: string;
  levelId?: string;
  newStartAt: Date;
  durationMinutes: number;
  newCourtId: string;
}

/** A drag refused only for rest time or court capacity, while the organizer decides whether to move it anyway. */
const dragMoveAnyway = ref<{ payload: DragReschedule; message: string } | null>(null);
const dragMoveAnywayLoading = ref(false);

async function onDragReschedule(payload: DragReschedule, force = false) {
  try {
    await scheduleStore.saveDragReschedule({
      tournamentId: tournamentId.value,
      ...payload,
      force,
    });
    notificationStore.showToast('success', 'Match rescheduled and locked');
  } catch (error) {
    logger.error('Failed to drag-reschedule match:', error);
    const message = force ? null : overridableConflictMessage(error);
    if (message && authStore.canManageTournament(tournamentId.value, tournament.value?.orgId)) {
      dragMoveAnyway.value = { payload, message };
      return;
    }
    notificationStore.showToast('error', scheduleErrorMessage(error, 'Failed to reschedule match'));
  }
}

async function confirmDragMoveAnyway(): Promise<void> {
  if (!dragMoveAnyway.value) return;
  dragMoveAnywayLoading.value = true;
  try {
    await onDragReschedule(dragMoveAnyway.value.payload, true);
  } finally {
    dragMoveAnywayLoading.value = false;
    dragMoveAnyway.value = null;
  }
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

function openScheduleDialog(match: Match) {
  selectedMatch.value = match;
  openDialog('schedule');
}



function openScoreDialog(match: Match): void {
  openManualScoreDialog(match);
}

// Alias: "Force Complete" opens the same score dialog
const openCompleteMatchDialog = openScoreDialog;

// Result corrections from the All matches menu, gated like the scoring list (MatchListView): organizers only, never a
// volunteer or PIN session.
const canCorrectResult = computed(() => authStore.isOrganizer && !route.meta.volunteerRole);
const correctionMatch = ref<Match | null>(null);
const showCorrectionDialog = ref(false);
const correctionScoringConfig = computed(() => resolveMatchScoringConfig(
  tournament.value?.settings,
  categories.value.find((c) => c.id === correctionMatch.value?.categoryId),
  correctionMatch.value?.stageId,
));
const openCorrectionDialog = (match: Match): void => {
  correctionMatch.value = match;
  showCorrectionDialog.value = true;
};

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
const showUnscheduleDialog = ref(false);
const matchToUnschedule = ref<QueueMatchRef | null>(null);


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

async function handleUnschedule(ref: QueueMatchRef) {
  matchToUnschedule.value = ref;
  showUnscheduleDialog.value = true;
}

async function confirmUnschedule(): Promise<void> {
  if (!matchToUnschedule.value) return;

  const ref = matchToUnschedule.value;
  const match = findMatchByRef(ref);

  showUnscheduleDialog.value = false;
  matchToUnschedule.value = null;

  if (!match) return;
  const { matchId, categoryId, levelId } = ref;

  try {
    await courtQueueStore.unscheduleMatch(
      tournamentId.value,
      matchId,
      categoryId,
      undefined,
      levelId || match.levelId
    );
    notificationStore.showToast('success', 'Match unscheduled and moved to queue');
  } catch (error) {
    logger.error('Failed to unschedule:', error);
    notificationStore.showToast('error', 'Failed to unschedule match');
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
        v-if="viewMode !== 'schedule'"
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

      <v-btn-toggle
        v-model="viewMode"
        mandatory
        density="compact"
        color="primary"
        variant="outlined"
        class="mr-2"
        divided
      >
        <v-btn
          value="command"
          prepend-icon="mdi-view-dashboard-variant"
          aria-label="Command Center view"
          :aria-pressed="viewMode === 'command'"
        >
          <span class="hidden-sm-and-down">Command Center</span>
        </v-btn>
        <v-btn
          value="schedule"
          prepend-icon="mdi-format-list-bulleted"
          aria-label="All matches view"
          :aria-pressed="viewMode === 'schedule'"
        >
          <span class="hidden-sm-and-down">All Matches</span>
        </v-btn>
      </v-btn-toggle>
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
      <div
        v-if="viewMode === 'schedule'"
        class="fill-height d-flex flex-column bg-background"
      >
        <div class="schedule-controls-sticky">
          <div class="px-4 py-3 bg-surface border-b">
            <filter-bar
              :search="scheduleFilters.searchQuery"
              :category="selectedCategory"
              :status="scheduleFilters.status"
              :court="scheduleFilters.courtId"
              :sort="scheduleSortValue"
              :enable-category="true"
              :enable-status="true"
              :enable-court="true"
              :category-options="categoryFilterOptions"
              :status-options="scheduleStatusFilterOptions"
              :court-options="scheduleCourtFilterOptions"
              :sort-options="scheduleSortOptions"
              search-label="Search"
              search-placeholder="Search participants or match number"
              :has-active-filters="hasActiveScheduleFilters"
              @update:search="scheduleFilters.searchQuery = $event"
              @update:category="selectedCategory = $event || 'all'"
              @update:status="updateScheduleStatus($event)"
              @update:court="scheduleFilters.courtId = $event || 'all'"
              @update:sort="scheduleSortValue = $event || 'time_asc'"
              @clear="resetScheduleFilters"
            />
          </div>

          <div class="px-4 py-2 bg-surface border-b">
            <div class="d-flex align-center justify-space-between flex-wrap ga-2">
              <div class="d-flex align-center flex-wrap ga-2">
                <span class="text-body-2 text-grey">{{ filteredMatches.length }} matches</span>
                <span class="text-caption text-medium-emphasis">Public</span>
                <v-btn-toggle
                  v-model="scheduleFilters.publicState"
                  mandatory
                  density="compact"
                  variant="outlined"
                  divided
                  class="schedule-public-toggle"
                >
                  <v-btn
                    v-for="filterOption in publicStateQuickFilters"
                    :key="filterOption.value"
                    :value="filterOption.value"
                    size="small"
                  >
                    {{ filterOption.label }}
                  </v-btn>
                </v-btn-toggle>
              </div>
              <div class="d-flex align-center ga-2 ml-auto schedule-toolbar-actions">
                <v-btn
                  size="small"
                  variant="outlined"
                  color="primary"
                  prepend-icon="mdi-calendar-account-outline"
                  @click="openPublicSchedulePage"
                >
                  Open Public Schedule
                </v-btn>
                <v-btn
                  v-if="scheduleViewMode === 'full'"
                  size="small"
                  variant="outlined"
                  color="success"
                  prepend-icon="mdi-microsoft-excel"
                  @click="handleExcelExport"
                >
                  Download Excel
                </v-btn>
                <v-btn-toggle
                  v-model="scheduleViewMode"
                  density="compact"
                  variant="outlined"
                  mandatory
                >
                  <v-btn
                    value="compact"
                    prepend-icon="mdi-view-compact"
                    size="small"
                  >
                    Compact
                  </v-btn>
                  <v-btn
                    value="full"
                    prepend-icon="mdi-table"
                    size="small"
                  >
                    Full
                  </v-btn>
                </v-btn-toggle>
              </div>
            </div>
          </div>

          <div class="px-4 py-1 bg-surface border-b d-flex align-center flex-wrap ga-2 schedule-legend">
            <v-chip
              size="x-small"
              color="success"
              variant="flat"
              prepend-icon="mdi-eye-check"
            >
              Published
            </v-chip>
            <v-chip
              size="x-small"
              color="warning"
              variant="flat"
              prepend-icon="mdi-file-document-edit-outline"
            >
              Draft
            </v-chip>
            <v-chip
              size="x-small"
              color="grey-darken-1"
              variant="flat"
              prepend-icon="mdi-eye-off-outline"
            >
              Not Scheduled
            </v-chip>
          </div>
        </div>

        <div
          v-if="scheduleViewMode === 'compact'"
          class="flex-grow-1 overflow-auto"
        >
          <v-data-table
            :items="filteredMatches"
            :headers="[
              { title: 'Code', key: 'displayCode', width: '88px', sortable: false },
              { title: 'Match', key: 'match', width: '34%', sortable: false },
              { title: 'Status', key: 'status', width: '100px', sortable: true },
              { title: 'Court', key: 'court', width: '120px', sortable: true },
              { title: 'Actions', key: 'actions', align: 'end', sortable: false },
            ]"
            :items-per-page="50"
            density="compact"
            class="fill-height schedule-table"
            fixed-header
            hover
            show-expand
            item-value="id"
          >
            <template #[`item.data-table-expand`]="{ item, internalItem, isExpanded, props: expandProps }">
              <v-btn
                v-bind="expandProps"
                :aria-label="`Details for match ${getDisplayCode(item)}`"
                :aria-expanded="isExpanded(internalItem)"
              />
            </template>

            <template #item.displayCode="{ item }">
              <span class="font-weight-bold text-primary text-caption">
                {{ getDisplayCode(item) }}
              </span>
            </template>

            <template #item.match="{ item }">
              <div class="d-flex flex-column py-1">
                <div class="d-flex align-center gap-2 mb-1">
                  <v-chip
                    size="x-small"
                    variant="outlined"
                    density="compact"
                  >
                    {{ getCategoryName(item.categoryId) }}
                  </v-chip>
                </div>
                <v-tooltip :text="getMatchParticipantsTooltip(item)">
                  <template #activator="{ props }">
                    <div
                      v-bind="props"
                      class="d-flex flex-column schedule-participants-cell"
                    >
                      <span
                        :class="{ 'font-weight-bold text-success': item.winnerId === item.participant1Id }"
                        class="text-body-2 schedule-participant-line"
                      >
                        {{ getMatchParticipantLabel(item, 'participant1') }}
                      </span>
                      <span
                        :class="{ 'font-weight-bold text-success': item.winnerId === item.participant2Id }"
                        class="text-body-2 schedule-participant-line"
                      >
                        {{ getMatchParticipantLabel(item, 'participant2') }}
                      </span>
                    </div>
                  </template>
                </v-tooltip>
                <div
                  v-if="item.scores && item.scores.length > 0"
                  class="mt-1"
                >
                  <span class="font-mono text-caption text-grey">
                    {{ getScoreLine(item) }}
                  </span>
                </div>
              </div>
            </template>

            <template #item.status="{ item }">
              <div class="d-flex flex-column align-start ga-1 py-1">
                <v-chip
                  size="small"
                  :color="getStatusColor(item.status)"
                  variant="flat"
                  class="text-uppercase font-weight-bold"
                  style="font-size: 10px; height: 20px;"
                >
                  {{ getStatusText(item) }}
                </v-chip>
                <v-chip
                  size="x-small"
                  variant="flat"
                  :color="getMatchScheduleStateColor(item)"
                  :prepend-icon="getMatchScheduleStateIcon(item)"
                  class="schedule-public-chip"
                >
                  {{ getMatchScheduleStateLabel(item) }}
                </v-chip>
              </div>
            </template>

            <template #item.court="{ item }">
              <div
                v-if="item.courtId"
                class="d-flex align-center"
              >
                <v-icon
                  size="small"
                  :color="item.status === 'in_progress' ? 'success' : 'grey'"
                  class="mr-1"
                >
                  mdi-court-sport
                </v-icon>
                <span class="text-body-2">{{ getCourtName(item.courtId) }}</span>
              </div>
              <span
                v-else
                class="text-grey-lighten-1 text-caption"
              >-</span>
            </template>

            <template #item.actions="{ item }">
              <div class="d-flex justify-end gap-1">
                <v-btn
                  v-if="canScoreMatch(item)"
                  size="small"
                  color="primary"
                  variant="tonal"
                  prepend-icon="mdi-scoreboard"
                  @click.stop="openScoreDialog(item)"
                >
                  Score
                </v-btn>
                <v-btn
                  v-if="canAssignCourtToMatch(item)"
                  size="small"
                  color="secondary"
                  variant="tonal"
                  prepend-icon="mdi-court-sport"
                  @click.stop="openAssignCourtDialog(item)"
                >
                  Assign
                </v-btn>
                <v-tooltip
                  v-else-if="shouldShowBlockedAssign(item)"
                  :text="getMatchAssignBlockersText(item)"
                >
                  <template #activator="{ props }">
                    <span v-bind="props">
                      <v-btn
                        size="small"
                        color="grey"
                        variant="tonal"
                        prepend-icon="mdi-lock-outline"
                        disabled
                      >
                        Assign
                      </v-btn>
                    </span>
                  </template>
                </v-tooltip>
                <v-menu>
                  <template #activator="{ props }">
                    <v-btn
                      icon="mdi-dots-vertical"
                      variant="text"
                      size="small"
                      :aria-label="`More actions for match ${getDisplayCode(item)}`"
                      v-bind="props"
                    />
                  </template>
                  <v-list density="compact">
                    <v-list-item
                      v-if="canAdminAssignAnyway(item)"
                      prepend-icon="mdi-alert-decagram-outline"
                      title="Assign Anyway (Admin)"
                      @click="openAssignCourtDialog(item, { ignoreCheckInGate: true })"
                    />
                    <v-list-item
                      v-if="shouldShowBlockedAssign(item) && !canAdminAssignAnyway(item)"
                      prepend-icon="mdi-lock-outline"
                      :title="getMatchAssignBlockersText(item)"
                      disabled
                    />
                    <v-list-item
                      prepend-icon="mdi-pencil"
                      title="Edit Schedule"
                      @click="openScheduleDialog(item)"
                    />
                    <v-list-item
                      v-if="canOpenSchedulePublishNow(item)"
                      prepend-icon="mdi-calendar-check-outline"
                      title="Schedule + Publish Now"
                      @click="openSchedulePublishNowDialog(item)"
                    />
                    <v-list-item 
                      v-if="item.status !== 'completed' && item.status !== 'walkover'"
                      prepend-icon="mdi-flag-checkered" 
                      title="Force Complete" 
                      @click="openCompleteMatchDialog(item)"
                    />
                    <v-list-item 
                      v-if="item.status === 'scheduled' || item.status === 'ready'"
                      prepend-icon="mdi-calendar-remove" 
                      title="Unschedule" 
                      color="warning"
                      @click="handleUnschedule({ matchId: item.id, categoryId: item.categoryId, levelId: item.levelId })"
                    />
                    <v-list-item
                      v-if="canCorrectResult && (item.status === 'completed' || item.status === 'walkover')"
                      prepend-icon="mdi-pencil-box-outline"
                      title="Correct result"
                      data-testid="match-control-correct-result"
                      @click="openCorrectionDialog(item)"
                    />
                    <v-list-item
                      prepend-icon="mdi-content-copy"
                      title="Copy match ID"
                      @click="copyMatchId(item)"
                    />
                  </v-list>
                </v-menu>
              </div>
            </template>

            <template #expanded-row="{ columns, item }">
              <tr>
                <td
                  :colspan="columns.length"
                  class="bg-grey-lighten-5 pa-4"
                >
                  <div class="d-flex flex-wrap gap-4 text-body-2">
                    <div><strong>Code:</strong> {{ getDisplayCode(item) }}</div>
                    <div><strong>Match:</strong> {{ getBracketCode(item) }}-{{ item.matchNumber }}</div>
                    <div><strong>Round:</strong> {{ item.round }}</div>
                    <div><strong>Category:</strong> {{ getCategoryName(item.categoryId) }}</div>
                    <div v-if="getMatchScheduleTime(item)">
                      <strong>Planned:</strong>
                      {{ new Date(getMatchScheduleTime(item)!).toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'}) }}
                    </div>
                    <div><strong>Public:</strong> {{ getMatchScheduleStateLabel(item) }}</div>
                    <div v-if="item.scores && item.scores.length > 0">
                      <strong>Score:</strong>
                      {{ getScoreLine(item) }}
                    </div>
                  </div>
                </td>
              </tr>
            </template>
          </v-data-table>
        </div>

        <div
          v-else
          class="flex-grow-1 overflow-auto"
        >
          <ScheduleGridView
            :matches="filteredMatches"
            :all-matches="matches"
            :courts="courts"
            :public-state="scheduleFilters.publicState"
            :get-category-name="getCategoryName"
            :get-participant-name="getParticipantName"
            @drag-reschedule="onDragReschedule($event)"
          />
        </div>
      </div>

      <div
        v-else
        class="fill-height d-flex flex-column"
      >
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

    <ScheduleMatchDialog
      v-model="showScheduleDialog"
      :match="selectedMatch"
      :tournament-id="tournamentId"
      :courts="courts"
      @saved="showScheduleDialog = false"
    />

    <MoveAnywayDialog
      :model-value="dragMoveAnyway !== null"
      :message="dragMoveAnyway?.message ?? ''"
      :loading="dragMoveAnywayLoading"
      @update:model-value="!$event && (dragMoveAnyway = null)"
      @confirm="confirmDragMoveAnyway"
    />

    <BaseDialog
      v-model="showSchedulePublishNowDialog"
      title="Schedule + Publish Now"
      max-width="500"
      @cancel="showSchedulePublishNowDialog = false"
    >
      <div v-if="schedulePublishMatch">
        <div class="text-body-2 mb-3">
          {{ getMatchDisplayName(schedulePublishMatch) }}
        </div>
        <v-text-field
          v-model="schedulePublishStart"
          type="datetime-local"
          label="Planned Start Time"
          variant="outlined"
          class="mb-2"
        />
        <v-alert
          type="info"
          variant="tonal"
          density="compact"
          class="mb-2"
        >
          Publishing unlocks assignment and shows planned time on Public Schedule.
        </v-alert>
      </div>
      <template #actions>
        <v-spacer />
        <v-btn
          variant="text"
          :disabled="schedulePublishLoading"
          @click="setSchedulePublishToDefault"
        >
          Now + {{ emergencyScheduleBufferMinutes }} min
        </v-btn>
        <v-btn
          variant="text"
          :disabled="schedulePublishLoading"
          @click="showSchedulePublishNowDialog = false"
        >
          Cancel
        </v-btn>
        <v-btn
          color="primary"
          :loading="schedulePublishLoading"
          @click="confirmSchedulePublishNow"
        >
          Save + Publish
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

    <ScoreCorrectionDialog
      v-if="canCorrectResult"
      v-model="showCorrectionDialog"
      :match="correctionMatch"
      :tournament-id="tournamentId"
      :category-id="correctionMatch?.categoryId"
      :scoring-config="correctionScoringConfig"
      @corrected="showCorrectionDialog = false"
    />

    <BaseDialog
      v-model="showUnscheduleDialog"
      title="Unschedule Match?"
      max-width="400"
      @cancel="showUnscheduleDialog = false"
    >
      <p class="text-body-1">
        Are you sure you want to unschedule this match? It will be moved back to the queue and the court will be released.
      </p>
      <template #actions>
        <v-spacer />
        <v-btn
          color="grey"
          variant="text"
          @click="showUnscheduleDialog = false"
        >
          Cancel
        </v-btn>
        <v-btn
          color="warning"
          @click="confirmUnschedule"
        >
          Unschedule
        </v-btn>
      </template>
    </BaseDialog>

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

.schedule-controls-sticky {
  position: sticky;
  top: 0;
  z-index: 6;
}

.schedule-toolbar-actions {
  flex-wrap: wrap;
  justify-content: flex-end;
}

.schedule-public-toggle :deep(.v-btn__content) {
  font-size: 0.75rem;
}

.schedule-legend :deep(.v-chip) {
  font-weight: $font-weight-medium;
}

.schedule-public-chip {
  font-weight: $font-weight-bold;
  letter-spacing: 0.2px;
}

.schedule-participants-cell {
  min-width: 0;
  max-width: 100%;
}

.schedule-participant-line {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 100%;
  line-height: 1.2;
}

:deep(.schedule-table .v-table__wrapper > table > thead > tr > th) {
  position: sticky;
  top: 0;
  z-index: 2;
  background: rgb(var(--v-theme-surface));
}

:deep(.schedule-table .v-table__wrapper > table > tbody > tr > td) {
  padding-top: 6px !important;
  padding-bottom: 6px !important;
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
  .schedule-toolbar-actions {
    width: 100%;
    justify-content: space-between;
    margin-left: 0 !important;
  }

  .schedule-public-toggle {
    width: 100%;
  }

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
