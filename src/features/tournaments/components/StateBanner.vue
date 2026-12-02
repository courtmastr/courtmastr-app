<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useMatchStore } from '@/stores/matches';
import StatusChip from '@/components/common/StatusChip.vue';
import StateChangeDialog from '@/features/tournaments/dialogs/StateChangeDialog.vue';
import {
  countOutstandingMatches,
  type OutstandingMatchCounts,
} from '@/features/tournaments/dialogs/stateChangeCopy';
import {
  getTournamentStateColor,
  getTournamentStateDescription,
  getTournamentStateLabel,
  isBracketLocked,
  isRosterLocked,
  isScoringLocked,
} from '@/guards/tournamentState';
import type { TournamentLifecycleState } from '@/types';

const props = withDefaults(defineProps<{
  state: TournamentLifecycleState;
  nextState: TournamentLifecycleState | null;
  isAdmin: boolean;
  transitionLoading?: boolean;
  /** Used to count unfinished matches before completing when the parent has no `liveStats`. */
  tournamentId?: string;
  /** Optional live stats — when provided, LIVE state renders as a compact strip */
  liveStats?: {
    inProgress: number;
    remaining: number;
    courtsFree: number;
    completed: number;
    total: number;
  };
  /** `header` renders the state chip and its actions inline for a PageHeader (redesign PR 4); dialogs are the same. */
  variant?: 'banner' | 'header';
  /** Header variant on a page that has its own primary action: the next step renders as a tonal button. */
  quiet?: boolean;
}>(), {
  quiet: false,
  variant: 'banner',
  transitionLoading: false,
  tournamentId: undefined,
  liveStats: undefined,
});

/** `advance` and `revert` are emitted only after the organizer confirms them in StateChangeDialog. */
const emit = defineEmits<{
  (e: 'advance'): void;
  (e: 'unlock'): void;
  (e: 'revert'): void;
}>();

const matchStore = useMatchStore();

const stateLabel = computed(() => getTournamentStateLabel(props.state));
const stateDescription = computed(() => getTournamentStateDescription(props.state));
const stateColor = computed(() => getTournamentStateColor(props.state));
const nextStateLabel = computed(() => (
  props.nextState ? getTournamentStateLabel(props.nextState) : null
));

/** Compact mode: LIVE state + stats available */
const isCompact = computed(() => props.state === 'LIVE' && !!props.liveStats);

/** Header variant: every match is finished, so completing the tournament is the next step. */
const allFinished = computed(() => !!props.liveStats && props.liveStats.total > 0 && props.liveStats.completed >= props.liveStats.total);

/** Header variant: the step shown as a button. Before Live it is the next step; when Live, only once all matches are done. */
const headerPrimary = computed<string | null>(() => {
  if (!props.isAdmin || !props.nextState || !nextStateLabel.value) return null;
  if (props.nextState === 'COMPLETED') return allFinished.value ? 'Complete tournament' : null;
  return `Move to ${nextStateLabel.value}`;
});

/** Header variant: completing early sits in the menu until every match is finished. */
const showCompleteInMenu = computed(() => props.isAdmin && props.nextState === 'COMPLETED' && !allFinished.value);
const hasHeaderMenu = computed(() => props.isAdmin && (showCompleteInMenu.value || props.state === 'COMPLETED' || props.state === 'BRACKET_LOCKED'));

/** Expand details panel in compact mode */
const showDetails = ref(false);

// ---- Confirm dialog (design review item 1) ----
const dialogOpen = ref(false);
const dialogTarget = ref<TournamentLifecycleState | null>(null);
const loadedCounts = ref<OutstandingMatchCounts | null>(null);
const countsLoading = ref(false);
const countsError = ref(false);

const dialogCounts = computed<OutstandingMatchCounts | null>(() => {
  if (props.liveStats) {
    return {
      onCourt: props.liveStats.inProgress,
      notPlayed: Math.max(0, props.liveStats.remaining),
      total: props.liveStats.total,
    };
  }
  return loadedCounts.value;
});

const loadCounts = async (): Promise<void> => {
  loadedCounts.value = null;
  countsError.value = false;
  if (props.liveStats) return;
  if (!props.tournamentId) {
    countsError.value = true;
    return;
  }
  countsLoading.value = true;
  try {
    loadedCounts.value = countOutstandingMatches(await matchStore.listAll(props.tournamentId, {}));
  } catch (error) {
    console.error('Error loading matches before completing the tournament:', error);
    countsError.value = true;
  } finally {
    countsLoading.value = false;
  }
};

const openDialog = (target: TournamentLifecycleState): void => {
  dialogTarget.value = target;
  dialogOpen.value = true;
  if (target === 'COMPLETED') void loadCounts();
};

const requestAdvance = (): void => {
  if (props.nextState) openDialog(props.nextState);
};

const requestReopen = (): void => {
  openDialog('LIVE');
};

const confirmDialog = (): void => {
  if (dialogTarget.value === 'LIVE' && props.state === 'COMPLETED') emit('revert');
  else emit('advance');
};

// The parent runs the transition; the dialog closes once the state actually changed (a failure keeps it open).
watch(() => props.state, () => {
  dialogOpen.value = false;
});

const completionPercent = computed(() => {
  if (!props.liveStats || props.liveStats.total === 0) return 0;
  return Math.round((props.liveStats.completed / props.liveStats.total) * 100);
});
</script>

<template>
  <!-- Header variant: state chip, the next step, and the other transitions in a menu -->
  <div
    v-if="variant === 'header'"
    class="state-header"
    data-testid="state-header"
  >
    <StatusChip
      :tone="state === 'LIVE' ? 'live' : 'neutral'"
      :label="stateLabel"
      :dot="state === 'LIVE'"
      data-testid="state-header-chip"
    />
    <v-btn
      v-if="headerPrimary"
      color="primary"
      :variant="quiet ? 'tonal' : 'flat'"
      :loading="transitionLoading"
      data-testid="state-header-primary"
      @click="requestAdvance"
    >
      {{ headerPrimary }}
    </v-btn>
    <v-menu
      v-if="hasHeaderMenu"
      location="bottom end"
    >
      <template #activator="{ props: menuProps }">
        <v-btn
          v-bind="menuProps"
          icon="mdi-flag-checkered"
          variant="text"
          aria-label="Tournament state actions"
          data-testid="state-header-menu"
        />
      </template>
      <v-list density="compact">
        <v-list-item
          v-if="showCompleteInMenu"
          prepend-icon="mdi-flag-checkered"
          title="Complete tournament"
          data-testid="state-header-complete"
          @click="requestAdvance"
        />
        <v-list-item
          v-if="state === 'COMPLETED'"
          prepend-icon="mdi-restore"
          title="Reopen tournament"
          data-testid="reopen-tournament"
          @click="requestReopen"
        />
        <v-list-item
          v-if="state === 'BRACKET_LOCKED'"
          prepend-icon="mdi-lock-open-alert"
          title="Emergency Unlock"
          @click="emit('unlock')"
        />
      </v-list>
    </v-menu>
  </div>

  <!-- Compact strip for LIVE state (when stats are provided) -->
  <v-sheet
    v-else-if="isCompact && liveStats"
    color="success"
    class="state-strip"
  >
    <div class="state-strip__content">
      <div class="d-flex align-center flex-wrap ga-3">
        <v-chip
          size="small"
          color="white"
          variant="elevated"
          class="font-weight-bold"
          label
        >
          <v-icon
            start
            size="14"
          >
            mdi-circle
          </v-icon>
          LIVE
        </v-chip>

        <span class="state-strip__stat">
          <v-icon
            size="14"
            class="mr-1"
          >mdi-play-circle</v-icon>
          {{ liveStats.inProgress }} in progress
        </span>
        <span class="state-strip__stat">
          <v-icon
            size="14"
            class="mr-1"
          >mdi-clock-outline</v-icon>
          {{ liveStats.remaining }} remaining
        </span>
        <span class="state-strip__stat">
          <v-icon
            size="14"
            class="mr-1"
          >mdi-map-marker</v-icon>
          {{ liveStats.courtsFree }} courts free
        </span>
        <span class="state-strip__stat">
          <v-icon
            size="14"
            class="mr-1"
          >mdi-check-circle</v-icon>
          {{ completionPercent }}% done
        </span>
      </div>

      <v-btn
        size="x-small"
        variant="text"
        color="white"
        :icon="showDetails ? 'mdi-chevron-up' : 'mdi-chevron-down'"
        :aria-label="showDetails ? 'Collapse state details' : 'Expand state details'"
        @click="showDetails = !showDetails"
      />
    </div>

    <!-- Expandable details -->
    <v-expand-transition>
      <div
        v-if="showDetails"
        class="state-strip__details"
      >
        <div class="d-flex flex-wrap gap-2 align-center">
          <v-chip
            size="x-small"
            :color="isRosterLocked(state) ? 'warning' : 'success'"
            variant="elevated"
          >
            Roster {{ isRosterLocked(state) ? 'Registration closed' : 'Registration open' }}
          </v-chip>
          <v-chip
            size="x-small"
            :color="isBracketLocked(state) ? 'warning' : 'success'"
            variant="elevated"
          >
            Bracket {{ isBracketLocked(state) ? 'Finalized' : 'Not finalized' }}
          </v-chip>
          <v-chip
            size="x-small"
            :color="isScoringLocked(state) ? 'warning' : 'success'"
            variant="elevated"
          >
            Scoring Format {{ isScoringLocked(state) ? 'Locked' : 'Editable' }}
          </v-chip>
          <v-spacer />
          <v-btn
            v-if="isAdmin && nextStateLabel"
            size="x-small"
            color="white"
            variant="outlined"
            prepend-icon="mdi-flag-checkered"
            :loading="transitionLoading"
            @click="requestAdvance"
          >
            {{ nextStateLabel }}
          </v-btn>
        </div>
      </div>
    </v-expand-transition>
  </v-sheet>

  <!-- Full card for non-LIVE states (or LIVE without stats) -->
  <v-card
    v-else
    class="mb-4"
    variant="tonal"
    :color="stateColor"
  >
    <v-card-text class="d-flex flex-column flex-md-row align-md-center justify-space-between gap-3">
      <div>
        <div class="d-flex align-center mb-1">
          <v-icon
            class="mr-2"
            size="20"
          >
            mdi-flag-checkered
          </v-icon>
          <span
            class="text-subtitle-1 font-weight-bold"
            style="color: var(--cm-ink);"
          >State: {{ stateLabel }}</span>
        </div>
        <div class="text-body-2 text-medium-emphasis">
          {{ stateDescription }}
        </div>
        <div class="d-flex flex-wrap gap-2 mt-2">
          <v-chip
            size="x-small"
            :color="isRosterLocked(state) ? 'warning' : 'success'"
            variant="tonal"
          >
            Roster {{ isRosterLocked(state) ? 'Registration closed' : 'Registration open' }}
          </v-chip>
          <v-chip
            size="x-small"
            :color="isBracketLocked(state) ? 'warning' : 'success'"
            variant="tonal"
          >
            Bracket {{ isBracketLocked(state) ? 'Finalized' : 'Not finalized' }}
          </v-chip>
          <v-chip
            size="x-small"
            :color="isScoringLocked(state) ? 'warning' : 'success'"
            variant="tonal"
          >
            Scoring Format {{ isScoringLocked(state) ? 'Locked' : 'Editable' }}
          </v-chip>
        </div>
      </div>

      <div
        v-if="isAdmin"
        class="state-banner__actions"
      >
        <v-btn
          v-if="nextStateLabel"
          color="primary"
          variant="flat"
          :loading="transitionLoading"
          @click="requestAdvance"
        >
          Move to {{ nextStateLabel }}
        </v-btn>
        <v-btn
          v-if="state === 'COMPLETED'"
          color="primary"
          variant="outlined"
          prepend-icon="mdi-restore"
          :loading="transitionLoading"
          data-testid="reopen-tournament"
          @click="requestReopen"
        >
          Reopen tournament
        </v-btn>
        <v-btn
          v-if="state === 'BRACKET_LOCKED'"
          color="error"
          variant="outlined"
          :loading="transitionLoading"
          @click="emit('unlock')"
        >
          Emergency Unlock
        </v-btn>
      </div>
    </v-card-text>
  </v-card>

  <StateChangeDialog
    v-if="dialogTarget"
    v-model="dialogOpen"
    :from-state="state"
    :to-state="dialogTarget"
    :loading="transitionLoading"
    :counts="dialogCounts"
    :counts-loading="countsLoading"
    :counts-error="countsError"
    @confirm="confirmDialog"
  />
</template>

<style scoped>
.state-header {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--cm-space-2);
}

.state-strip {
  color: white;
  border-radius: 0;
}

.state-strip__content {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 16px;
  gap: 12px;
  flex-wrap: wrap;
}

.state-strip__stat {
  display: inline-flex;
  align-items: center;
  font-size: 0.8125rem;
  font-weight: 500;
  opacity: 0.95;
  white-space: nowrap;
}

.state-banner__actions {
  display: flex;
  gap: 8px;
}

@media (max-width: 599px) {
  .state-banner__actions {
    flex-direction: column;
    width: 100%;
  }

  .state-banner__actions .v-btn {
    width: 100%;
    min-height: 44px;
  }
}

.state-strip__details {
  padding: 8px 16px 10px;
  border-top: 1px solid rgba(255, 255, 255, 0.2);
}
</style>
