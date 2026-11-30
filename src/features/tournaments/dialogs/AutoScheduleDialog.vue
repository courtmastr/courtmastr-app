<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import { useDisplay } from 'vuetify';
import { useMatchStore } from '@/stores/matches';
import { useNotificationStore } from '@/stores/notifications';
import { useTournamentStore } from '@/stores/tournaments';
import type { ScheduleResult } from '@/scheduling/types';
import { resolveScheduleTargetsForCategory } from '@/scheduling/autoScheduleTargets';
import { useScheduleOrchestrator } from '@/scheduling/useScheduleOrchestrator';
import BaseDialog from '@/components/common/BaseDialog.vue';
import { buildDisplayCodeMap, buildGlobalMatchKey } from '@/features/tournaments/utils/matchDisplayIdentity';
import type { Category, Court } from '@/types';
import { toDateTimeLocalValue } from '@/utils/dateTime';

type ScheduleDialogContext = 'reflow' | 'schedule';

const props = defineProps<{
  modelValue: boolean;
  tournamentId: string;
  categories: Category[];
  courts: Court[];
  dialogContext?: ScheduleDialogContext;
  initialCategoryIds?: string[];
}>();

const emit = defineEmits<{
  'update:modelValue': [value: boolean];
  'scheduled': [result: ScheduleResult];
}>();

const matchStore = useMatchStore();
const notificationStore = useNotificationStore();
const tournamentStore = useTournamentStore();

// ── orchestrator ──────────────────────────────────────────────────────────────
// The orchestrator receives the static tournament/courts/categories.  Because
// props may change when the dialog is reused, we pass them lazily via closures
// inside the run/publish calls rather than binding them once at setup time.
// For scheduleTargets (the computed exposed by the orchestrator) we create a
// local orchestrator bound to the current props at render time.
const orchestrator = computed(() =>
  useScheduleOrchestrator(props.tournamentId, props.courts, props.categories)
);

// Aliases – the template uses these names directly.
const isRunning = computed(() => orchestrator.value.isRunning.value);
const isPublishing = computed(() => orchestrator.value.isPublishing.value);
const lastResult = computed(() => orchestrator.value.lastResult.value);
const hasDraft = computed(() => orchestrator.value.hasDraft.value);

// loading / publishing aliases kept for template backward-compat
const loading = computed(() => isRunning.value);
const publishing = computed(() => isPublishing.value);

// ── local form state ──────────────────────────────────────────────────────────
const selectedCategoryIds = ref<string[]>([]);
const startTime = ref('');
const matchDuration = ref(20);
const breakTime = ref(5);
const concurrency = ref(0); // 0 = use all active courts
const allowPublishedChanges = ref(false);

// ── derived UI state ──────────────────────────────────────────────────────────
const isReflowContext = computed(() => props.dialogContext !== 'schedule');
// One dialog, one name (Match Control and Categories): "Re-schedule" once anything in the selection is published.
const hasPublishedInSelection = computed(() => {
  const scope = selectedCategoryIds.value.length > 0
    ? new Set(selectedCategoryIds.value)
    : new Set(props.categories.map((category) => category.id));
  return matchStore.matches.some(
    (match) => scope.has(match.categoryId) && (match.scheduleStatus === 'published' || Boolean(match.publishedAt))
  );
});
const dialogTitle = computed(() =>
  hasPublishedInSelection.value ? 'Re-schedule matches' : 'Schedule matches'
);
const { xs } = useDisplay();
const runDraftLabel = computed(() => (lastResult.value ? 'Re-run draft' : 'Create draft'));
const publishLabel = computed(() => {
  const count = lastResult.value?.totalScheduled ?? 0;
  return `Publish ${count} ${count === 1 ? 'match' : 'matches'}`;
});
const displayCodeMap = computed(() =>
  buildDisplayCodeMap(
    matchStore.matches,
    (categoryId) => props.categories.find((category) => category.id === categoryId)?.name ?? ''
  )
);
function getUnscheduledLabel(matchId: string): string {
  const match = matchStore.matches.find((candidate) => candidate.id === matchId);
  if (!match) return 'Match';
  return displayCodeMap.value.get(buildGlobalMatchKey(match)) ?? `Round ${match.round} Match ${match.matchNumber}`;
}

const activeCourts = computed(() =>
  [...props.courts]
    .filter((court) => court.status !== 'maintenance')
    .sort((a, b) => a.number - b.number)
);
const activeCourtIds = computed(() => activeCourts.value.map((court) => court.id));
const availableCourtCount = computed(() => activeCourtIds.value.length);
const selectedCategories = computed(() =>
  props.categories.filter((category) => selectedCategoryIds.value.includes(category.id))
);
const categoryTargets = computed(() =>
  selectedCategories.value.map((category) => ({
    categoryId: category.id,
    targets: resolveScheduleTargetsForCategory(category, matchStore.matches),
  }))
);
const scheduleTargets = computed(() =>
  categoryTargets.value.flatMap((entry) => entry.targets)
);
const replacesLevelSchedules = computed(() =>
  scheduleTargets.value.some((target) => Boolean(target.levelId))
);
// ── dialog lifecycle ──────────────────────────────────────────────────────────

function getDefaultStartTimeValue(): string {
  return toDateTimeLocalValue(new Date());
}

function getInitialCategorySelection(): string[] {
  const available = new Set(props.categories.map((category) => category.id));
  const requested = (props.initialCategoryIds ?? []).filter((categoryId) => available.has(categoryId));
  if (requested.length > 0) {
    return [...new Set(requested)];
  }
  return props.categories.map((category) => category.id);
}

function resetDialogState(): void {
  selectedCategoryIds.value = getInitialCategorySelection();
  orchestrator.value.lastResult.value = null;
  matchDuration.value = tournamentStore.currentTournament?.settings?.matchDurationMinutes ?? 20;
  breakTime.value = Number(
    (tournamentStore.currentTournament?.settings as { bufferMinutes?: number } | undefined)
      ?.bufferMinutes ?? 5
  );
  concurrency.value = 0;
  allowPublishedChanges.value = false;
  startTime.value = getDefaultStartTimeValue();
}

watch(
  () => props.modelValue,
  (isOpen) => {
    if (isOpen) {
      resetDialogState();
    }
  }
);

// ── actions ───────────────────────────────────────────────────────────────────

async function runSchedule() {
  if (selectedCategoryIds.value.length === 0) {
    notificationStore.showToast('error', 'Please select at least one category');
    return;
  }
  if (!startTime.value) {
    notificationStore.showToast('error', 'Please set a start time');
    return;
  }
  if (availableCourtCount.value === 0) {
    notificationStore.showToast('error', 'No available courts to schedule');
    return;
  }

  const poolCategoriesWithNoStage = selectedCategories.value.filter(
    (category) => category.format === 'pool_to_elimination' && category.poolStageId == null
  );
  if (poolCategoriesWithNoStage.length > 0) {
    const names = poolCategoriesWithNoStage.map((category) => category.name).join(', ');
    notificationStore.showToast(
      'warning',
      `Pool brackets not generated for: ${names}. Generate pool brackets first, then schedule.`
    );
    return;
  }

  try {
    const result = await orchestrator.value.run({
      selectedCategoryIds: selectedCategoryIds.value,
      startTime: new Date(startTime.value),
      matchDurationMinutes: matchDuration.value,
      bufferMinutes: breakTime.value,
      concurrency: concurrency.value,
      isReflowContext: isReflowContext.value,
      allowPublishedChanges: allowPublishedChanges.value,
    });
    emit('scheduled', result);
  } catch {
    // orchestrator already showed a toast; nothing more to do here
  }
}

async function publishDraftSchedule() {
  if (!lastResult.value) return;

  try {
    await orchestrator.value.publish(lastResult.value.scheduledCategoryIds);
    emit('update:modelValue', false);
  } catch {
    // orchestrator already showed a toast
  }
}

// T-09: say so when later knockout rounds had to wait for the matches feeding them.
const feederWaitText = computed(() => {
  const rest = lastResult.value?.restMinutes;
  return rest === null || rest === undefined
    ? 'Later rounds start after the matches that feed them.'
    : `Later rounds start after the matches that feed them, with ${rest} min rest.`;
});

function formatTime(date: Date | null): string {
  if (!date) return '—';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}
</script>

<template>
  <BaseDialog
    :model-value="modelValue"
    :title="dialogTitle"
    max-width="680"
    :fullscreen="xs"
    @update:model-value="$emit('update:modelValue', $event)"
  >
    <p class="text-body-2 text-medium-emphasis mb-4">
      Creates a draft. Players see times only after you publish.
    </p>

    <v-alert
      v-if="replacesLevelSchedules && !isReflowContext"
      type="warning"
      variant="tonal"
      density="comfortable"
      class="mb-4"
    >
      Existing level schedule for selected categories will be replaced. Pool/base schedule remains unchanged.
    </v-alert>

    <v-select
      v-model="selectedCategoryIds"
      :items="categories"
      item-title="name"
      item-value="id"
      label="Categories"
      multiple
      chips
      closable-chips
      variant="outlined"
      class="mb-4"
    >
      <template #prepend-item>
        <v-list-item
          title="Select All"
          @click="selectedCategoryIds = categories.map((category) => category.id)"
        />
        <v-divider class="mt-2" />
      </template>
    </v-select>

    <v-text-field
      v-model="startTime"
      type="datetime-local"
      label="Start time"
      variant="outlined"
      hint="Matches on court or finished are not moved."
      persistent-hint
      class="mb-4"
    />

    <v-row class="mb-2">
      <v-col
        cols="12"
        md="4"
      >
        <v-text-field
          v-model.number="matchDuration"
          type="number"
          min="5"
          label="Match Duration (min)"
          variant="outlined"
        />
      </v-col>
      <v-col
        cols="12"
        md="4"
      >
        <v-text-field
          v-model.number="breakTime"
          type="number"
          min="0"
          label="Buffer Between (min)"
          variant="outlined"
        />
      </v-col>
      <v-col
        cols="12"
        md="4"
      >
        <v-text-field
          v-model.number="concurrency"
          type="number"
          min="0"
          :max="availableCourtCount"
          :placeholder="`${availableCourtCount}`"
          label="Simultaneous Matches"
          variant="outlined"
          :hint="`0 = use all available courts (${availableCourtCount})`"
          persistent-hint
        />
      </v-col>
    </v-row>

    <v-switch
      v-if="isReflowContext"
      v-model="allowPublishedChanges"
      density="compact"
      color="warning"
      inset
      hide-details
      class="mb-2"
      label="Allow published time changes during reflow"
    />

    <v-alert
      v-if="lastResult"
      :type="lastResult.totalUnscheduled > 0 ? 'warning' : 'success'"
      variant="tonal"
      class="mb-4"
    >
      <div class="d-flex justify-space-between mb-1">
        <span class="font-weight-medium">Draft Ready</span>
        <v-chip
          size="small"
          variant="tonal"
          color="primary"
        >
          draft
        </v-chip>
      </div>
      <div class="text-body-2">
        <div>Scheduled: <strong>{{ lastResult.totalScheduled }}</strong> matches</div>
        <div>Estimated end: <strong>{{ formatTime(lastResult.estimatedEndTime) }}</strong></div>
        <div
          v-if="lastResult.waitedForFeeders > 0"
          data-testid="draft-feeder-wait"
        >
          {{ feederWaitText }}
        </div>
        <div
          v-if="lastResult.totalUnscheduled > 0"
          data-testid="draft-unplaced"
        >
          {{ lastResult.totalUnscheduled }} {{ lastResult.totalUnscheduled === 1 ? 'match' : 'matches' }} could not be placed. Add court time or shorten matches.
        </div>
      </div>
    </v-alert>

    <v-expansion-panels
      v-if="lastResult && lastResult.unscheduledList.length > 0"
      class="mb-4"
    >
      <v-expansion-panel>
        <v-expansion-panel-title class="text-caption text-warning">
          {{ lastResult.unscheduledList.length }} unscheduled — click for details
        </v-expansion-panel-title>
        <v-expansion-panel-text>
          <div
            v-for="item in lastResult.unscheduledList"
            :key="item.matchId"
            class="text-caption mb-1"
          >
            <span class="font-weight-medium">{{ getUnscheduledLabel(item.matchId) }}</span>: {{ item.reason }}
          </div>
        </v-expansion-panel-text>
      </v-expansion-panel>
    </v-expansion-panels>

    <template #actions>
      <div :class="['schedule-dialog__actions', { 'schedule-dialog__actions--phone': xs }]">
        <v-btn
          variant="text"
          min-height="44"
          :disabled="loading || publishing"
          @click="$emit('update:modelValue', false)"
        >
          Cancel
        </v-btn>
        <v-btn
          :variant="hasDraft ? 'outlined' : 'flat'"
          :color="hasDraft ? undefined : 'primary'"
          min-height="44"
          :loading="loading"
          :disabled="publishing"
          @click="runSchedule"
        >
          {{ runDraftLabel }}
        </v-btn>
        <v-btn
          v-if="hasDraft"
          color="primary"
          variant="flat"
          min-height="44"
          :loading="publishing"
          :disabled="loading"
          @click="publishDraftSchedule"
        >
          {{ publishLabel }}
        </v-btn>
      </div>
    </template>
  </BaseDialog>
</template>

<style scoped>
.schedule-dialog__actions {
  display: flex;
  width: 100%;
  justify-content: flex-end;
  gap: 8px;
}

/* Phone: actions in the pinned footer, primary last and full width. */
.schedule-dialog__actions--phone {
  flex-wrap: wrap;
}

.schedule-dialog__actions--phone > :last-child {
  flex: 1 0 100%;
  margin-inline-start: 0;
}
</style>
