<script setup lang="ts">
// Planner page (spec 03 PR 3c): plan one venue day for chosen categories. Preview writes nothing; Apply runs the same
// plan on the ledger. Another organizer's change, or a raced command, shows in the banner from the schedule store.
// The grid draws the day from the ledger, with preview ghosts on top.
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { useMatchStore } from '@/stores/matches';
import { useRegistrationStore } from '@/stores/registrations';
import { useMatchScheduleStore } from '@/stores/schedule';
import { useNotificationStore } from '@/stores/notifications';
import { useTournamentStore } from '@/stores/tournaments';
import { useParticipantResolver } from '@/composables/useParticipantResolver';
import { isApiError, type Schema } from '@/services/api';
import { localDayKey } from '@/utils/dateTime';
import { logger } from '@/utils/logger';
import PageHeader from '@/components/common/PageHeader.vue';
import StatusChip from '@/components/common/StatusChip.vue';
import ScheduleGridView from '@/features/tournaments/components/ScheduleGridView.vue';
import ScheduleMatchDialog from '@/features/tournaments/dialogs/ScheduleMatchDialog.vue';
import CourtWindowsCard from '@/features/tournaments/components/CourtWindowsCard.vue';
import { buildDisplayCodeMap, buildGlobalMatchKey } from '@/features/tournaments/utils/matchDisplayIdentity';
import {
  defaultPlannerDay,
  moveInOrder,
  PLANNER_MODES,
  plannerRequest,
  reasonText,
  suggestionLines,
  type PlannerMode,
} from '@/features/tournaments/utils/plannerRequest';
import { ghostMatches, ledgerMatches } from '@/features/tournaments/utils/venueDayGrid';
import { buildScheduleExportRows, downloadScheduleAsExcel } from '@/features/tournaments/utils/scheduleExport';

const route = useRoute();
const scheduleStore = useMatchScheduleStore();
const tournamentStore = useTournamentStore();
const notificationStore = useNotificationStore();
const matchStore = useMatchStore();
const registrationStore = useRegistrationStore();
const { getParticipantName } = useParticipantResolver();

const tournamentId = computed(() => route.params.tournamentId as string);
const categories = computed(() => tournamentStore.categories);
const courts = computed(() => [...tournamentStore.courts].sort((a, b) => a.number - b.number));
const categoryName = (id: string): string => categories.value.find((c) => c.id === id)?.name ?? 'Category';

const day = ref('');
const categoryIds = ref<string[]>([]);
const mode = ref<PlannerMode>('sequential');
const startTime = ref('09:00');
const endTime = ref('');
const matchDurationMinutes = ref(30);
const minRestMinutes = ref(15);
const courtIds = ref<string[]>([]);

const previewing = ref(false);
const applying = ref(false);
const formError = ref<string | null>(null);
const preview = ref<Schema<'VenueDaySchedulePreview'> | null>(null);
const applied = ref<Schema<'VenueDayGenerateResult'> | null>(null);

const request = computed(() =>
  plannerRequest({
    day: day.value,
    categoryIds: categoryIds.value,
    mode: mode.value,
    startTime: startTime.value,
    endTime: endTime.value ?? '',
    matchDurationMinutes: Number(matchDurationMinutes.value),
    minRestMinutes: Number(minRestMinutes.value),
    courtIds: courtIds.value,
  }),
);

const unplaced = computed(() => applied.value?.unscheduled ?? preview.value?.unscheduled ?? []);
const previewByCategory = computed(() => {
  const counts = new Map<string, number>();
  for (const a of preview.value?.assignments ?? []) counts.set(a.categoryId, (counts.get(a.categoryId) ?? 0) + 1);
  return [...counts.entries()];
});
const stalePreview = computed(() => preview.value !== null && preview.value.basedOnVersion !== scheduleStore.version);
const modeHint = computed(() => PLANNER_MODES.find((m) => m.value === mode.value)?.hint ?? '');
// Court use is two choices plus a checkbox; the three request values stay (`plannerRequest.ts`).
const courtUse = computed<'sequential' | 'split'>({
  get: () => (mode.value === 'sequential' ? 'sequential' : 'split'),
  set: (use) => { mode.value = use === 'sequential' ? 'sequential' : 'parallel_locked'; },
});
const borrowIdle = computed<boolean>({
  get: () => mode.value === 'parallel_flexible',
  set: (borrow) => { mode.value = borrow ? 'parallel_flexible' : 'parallel_locked'; },
});
// Under 1024 the settings fold into a panel above the result (CSS decides; this is only the open state there).
const settingsOpen = ref(false);
const settingsSummary = computed(() => [
  day.value,
  `${categoryIds.value.length} ${categoryIds.value.length === 1 ? 'category' : 'categories'}`,
  PLANNER_MODES.find((m) => m.value === mode.value)?.title ?? '',
  `from ${startTime.value}`,
].filter(Boolean).join(' · '));
const addable = computed(() => categories.value.filter((c) => !categoryIds.value.includes(c.id)));

const displayCodes = computed(() => buildDisplayCodeMap(matchStore.matches, categoryName));
const matchLabel = (matchId: string): string => {
  const match = matchStore.matches.find((m) => m.id === matchId);
  return match ? (displayCodes.value.get(buildGlobalMatchKey(match)) ?? `Match ${match.matchNumber}`) : 'A match';
};
const suggestions = computed(() => suggestionLines(preview.value?.recommendations ?? [], categoryName, matchLabel));

const ghostIds = computed(() => new Set(preview.value?.assignments.map((a) => a.matchId) ?? []));
const gridMatches = computed(() => {
  const venueDay = scheduleStore.venueDay;
  if (!venueDay) return [];
  const placed = ledgerMatches(matchStore.matches, venueDay);
  if (!preview.value) return placed;
  return [...placed.filter((m) => !ghostIds.value.has(m.id)), ...ghostMatches(matchStore.matches, preview.value.assignments)];
});

const exportDay = async (): Promise<void> => {
  const venueDay = scheduleStore.venueDay;
  if (!venueDay) return;
  const courtName = (id: string | undefined): string => courts.value.find((c) => c.id === id)?.name ?? '';
  const rows = buildScheduleExportRows(ledgerMatches(matchStore.matches, venueDay), categoryName, getParticipantName, courtName, {
    allMatches: matchStore.matches,
  });
  try {
    await downloadScheduleAsExcel(rows, `${tournamentStore.currentTournament?.name ?? 'tournament'} ${venueDay.day}`);
  } catch (err) {
    logger.error('Error exporting the schedule:', err);
    notificationStore.showToast('error', 'Could not export the schedule');
  }
};

const failure = (err: unknown, fallback: string): string => (isApiError(err) ? err.userMessage : fallback);

const validBody = (): Schema<'VenueDayScheduleRequest'> | null => {
  const body = request.value;
  formError.value = 'error' in body ? body.error : null;
  return 'error' in body ? null : body;
};

const loadDay = async (): Promise<void> => {
  if (!day.value) return;
  try {
    await scheduleStore.loadVenueDay(tournamentId.value, day.value);
  } catch (err) {
    logger.error('Error loading the venue day:', err);
  }
};

const runPreview = async (): Promise<void> => {
  const body = validBody();
  if (!body) return;
  previewing.value = true;
  applied.value = null;
  try {
    preview.value = await scheduleStore.previewDay(tournamentId.value, day.value, body);
  } catch (err) {
    logger.error('Error previewing the schedule:', err);
    notificationStore.showToast('error', failure(err, 'Could not preview the schedule'));
  } finally {
    previewing.value = false;
  }
};

const runApply = async (): Promise<void> => {
  const body = validBody();
  if (!body) return;
  applying.value = true;
  scheduleStore.showNotice(null);
  try {
    applied.value = await scheduleStore.generateDay(tournamentId.value, day.value, body);
    preview.value = null;
    notificationStore.showToast('success', `Schedule applied for ${day.value}.`);
  } catch (err) {
    logger.error('Error applying the schedule:', err);
    // A raced command already shows the re-check banner; a plain refusal gets a toast.
    if (!scheduleStore.notice) notificationStore.showToast('error', failure(err, 'Could not apply the schedule'));
  } finally {
    applying.value = false;
  }
};

// Publish bar: per category on this day, its draft slots (changes since the last publish) and published ones.
const publishRows = computed(() => {
  const slots = scheduleStore.venueDay?.slots ?? [];
  return categories.value.flatMap((c) => {
    const own = slots.filter((s) => s.categoryId === c.id);
    if (own.length === 0) return [];
    const drafts = own.filter((s) => !s.published).length;
    return [{ id: c.id, name: c.name, drafts, published: own.length - drafts }];
  });
});
const publishingId = ref<string | null>(null);

const setPublished = async (categoryId: string, publish: boolean): Promise<void> => {
  const venueDay = scheduleStore.venueDay;
  if (!venueDay) return;
  publishingId.value = categoryId;
  scheduleStore.showNotice(null);
  try {
    if (publish) await scheduleStore.publishDay(tournamentId.value, venueDay.day, categoryId);
    else await scheduleStore.unpublishDay(tournamentId.value, venueDay.day, categoryId);
    notificationStore.showToast('success', `${categoryName(categoryId)} ${publish ? 'published' : 'unpublished'} for ${venueDay.day}.`);
  } catch (err) {
    logger.error('Error changing what is published:', err);
    if (!scheduleStore.notice) notificationStore.showToast('error', failure(err, publish ? 'Could not publish' : 'Could not unpublish'));
  } finally {
    publishingId.value = null;
  }
};

const movingMatchId = ref<string | null>(null);
const movingMatch = computed(() => matchStore.matches.find((m) => m.id === movingMatchId.value) ?? null);
const showMove = computed<boolean>({
  get: () => movingMatchId.value !== null,
  set: (open) => { if (!open) movingMatchId.value = null; },
});

const toggleLock = async (matchId: string, locked: boolean): Promise<void> => {
  scheduleStore.showNotice(null);
  try {
    await scheduleStore.setLocks(tournamentId.value, day.value, [matchId], locked);
  } catch (err) {
    logger.error('Error changing the lock:', err);
    if (!scheduleStore.notice) notificationStore.showToast('error', failure(err, 'Could not change the lock'));
  }
};

const addCategory = (id: string | null): void => {
  if (id) categoryIds.value = [...categoryIds.value, id];
};

let unwatch: (() => void) | null = null;

onMounted(async () => {
  try {
    await tournamentStore.fetchTournament(tournamentId.value);
  } catch (err) {
    logger.error('Error loading the tournament for the planner:', err);
  }
  const start = tournamentStore.currentTournament?.startDate;
  day.value = defaultPlannerDay(start ? localDayKey(start) : '', localDayKey(new Date()));
  // ?category=<id> (from the Categories page) plans that category alone.
  const only = categories.value.find((c) => c.id === route.query.category);
  categoryIds.value = only ? [only.id] : categories.value.map((c) => c.id);
  unwatch = scheduleStore.watchVenueDay(tournamentId.value);
  try {
    await matchStore.fetchMatches(tournamentId.value);
  } catch (err) {
    logger.error('Error loading matches for the planner:', err);
  }
  matchStore.subscribeAllMatches(tournamentId.value);
  registrationStore.subscribeRegistrations(tournamentId.value);
  registrationStore.subscribePlayers(tournamentId.value);
});

onBeforeUnmount(() => {
  unwatch?.();
  matchStore.unsubscribeAll();
  registrationStore.unsubscribeAll();
});

// A run result describes one version of the day; any later change (a move, take off the plan, court time, another
// organizer) makes it stale.
watch(() => scheduleStore.venueDay?.version, (version) => {
  if (applied.value && version !== applied.value.venueDay.version) applied.value = null;
  if (preview.value && version !== preview.value.basedOnVersion) preview.value = null;
});

watch(day, () => {
  preview.value = null;
  applied.value = null;
  void loadDay();
});
</script>

<template>
  <v-container
    fluid
    class="pa-4"
  >
    <PageHeader
      title="Planner"
      :context="tournamentStore.currentTournament?.name"
    >
      <template #status>
        <StatusChip
          v-if="scheduleStore.venueDay"
          tone="neutral"
          :label="`Plan version ${scheduleStore.version}`"
        />
      </template>
      <template #actions>
        <v-btn
          variant="outlined"
          prepend-icon="mdi-eye-outline"
          :loading="previewing"
          :disabled="applying || !day"
          min-height="44"
          data-testid="planner-preview"
          @click="runPreview"
        >
          Preview
        </v-btn>
        <v-btn
          color="primary"
          variant="flat"
          prepend-icon="mdi-calendar-check"
          :loading="applying"
          :disabled="previewing || !day"
          min-height="44"
          data-testid="planner-apply"
          @click="runApply"
        >
          Apply
        </v-btn>
      </template>
    </PageHeader>

    <v-alert
      v-if="scheduleStore.notice"
      class="mb-4"
      :type="scheduleStore.notice.kind === 'refused' ? 'warning' : 'info'"
      variant="tonal"
      closable
      role="status"
      data-testid="planner-notice"
      @click:close="scheduleStore.showNotice(null)"
    >
      {{ scheduleStore.notice.text }}
    </v-alert>

    <v-alert
      v-if="formError"
      type="error"
      variant="tonal"
      density="compact"
      class="mb-4"
      role="alert"
    >
      {{ formError }}
    </v-alert>

    <div class="planner">
      <v-card
        variant="outlined"
        class="planner__settings"
        :class="{ 'planner__settings--open': settingsOpen }"
        data-testid="planner-settings"
      >
        <button
          type="button"
          class="planner__settings-toggle"
          :aria-expanded="settingsOpen"
          aria-controls="planner-settings-body"
          data-testid="planner-settings-toggle"
          @click="settingsOpen = !settingsOpen"
        >
          <span class="planner__settings-title">Plan settings</span>
          <span class="planner__settings-summary">{{ settingsSummary }}</span>
          <v-icon :icon="settingsOpen ? 'mdi-chevron-up' : 'mdi-chevron-down'" />
        </button>
        <h2 class="planner__heading planner__settings-heading">
          Plan a day
        </h2>
        <div
          id="planner-settings-body"
          class="planner__settings-body"
        >
          <v-text-field
            v-model="day"
            type="date"
            label="Day"
            density="comfortable"
            class="mb-2"
          />

          <div class="planner__label">
            Categories, in priority order
          </div>
          <v-list
            density="compact"
            class="planner__categories mb-3"
            data-testid="planner-categories"
          >
            <v-list-item
              v-if="categoryIds.length === 0"
              title="No categories picked"
            />
            <v-list-item
              v-for="(id, index) in categoryIds"
              :key="id"
              :title="categoryName(id)"
            >
              <template #prepend>
                <span class="planner__order">{{ index + 1 }}</span>
              </template>
              <template #append>
                <v-btn
                  icon="mdi-arrow-up"
                  variant="text"
                  size="small"
                  :disabled="index === 0"
                  :aria-label="`Move ${categoryName(id)} up`"
                  @click="categoryIds = moveInOrder(categoryIds, id, -1)"
                />
                <v-btn
                  icon="mdi-arrow-down"
                  variant="text"
                  size="small"
                  :disabled="index === categoryIds.length - 1"
                  :aria-label="`Move ${categoryName(id)} down`"
                  @click="categoryIds = moveInOrder(categoryIds, id, 1)"
                />
                <v-btn
                  icon="mdi-close"
                  variant="text"
                  size="small"
                  :aria-label="`Leave ${categoryName(id)} out`"
                  @click="categoryIds = categoryIds.filter((c) => c !== id)"
                />
              </template>
            </v-list-item>
          </v-list>
          <v-select
            v-if="addable.length > 0"
            :items="addable"
            item-title="name"
            item-value="id"
            label="Add a category"
            density="comfortable"
            :model-value="null"
            @update:model-value="addCategory"
          />

          <div
            id="planner-court-use-label"
            class="planner__label"
          >
            Court use
          </div>
          <v-radio-group
            v-model="courtUse"
            aria-labelledby="planner-court-use-label"
            density="comfortable"
            hide-details
            data-testid="planner-court-use"
          >
            <v-radio
              label="One after another"
              value="sequential"
            />
            <v-radio
              label="Split courts"
              value="split"
            />
          </v-radio-group>
          <v-checkbox
            v-if="courtUse === 'split'"
            v-model="borrowIdle"
            label="Borrow idle courts"
            density="comfortable"
            hide-details
            class="planner__borrow"
            data-testid="planner-borrow-idle"
          />
          <div
            class="planner__hint mb-3"
            data-testid="planner-mode-hint"
          >
            {{ modeHint }}
          </div>

          <div class="planner__pair">
            <v-text-field
              v-model="startTime"
              type="time"
              label="Start"
              density="comfortable"
              hide-details
            />
            <v-text-field
              v-model="endTime"
              type="time"
              label="End"
              clearable
              density="comfortable"
              hide-details
            />
          </div>
          <div class="planner__hint mb-3">
            End is optional. Empty: end of the day.
          </div>
          <v-text-field
            v-model.number="matchDurationMinutes"
            type="number"
            min="1"
            max="600"
            label="Match length"
            suffix="min"
            density="comfortable"
          />
          <v-text-field
            v-model.number="minRestMinutes"
            type="number"
            min="0"
            max="600"
            label="Rest between matches"
            suffix="min"
            density="comfortable"
          />

          <v-select
            v-model="courtIds"
            :items="courts"
            item-title="name"
            item-value="id"
            label="Courts"
            hint="In priority order. Empty: every court the tournament may use"
            persistent-hint
            multiple
            chips
            closable-chips
            density="comfortable"
          />
        </div>
      </v-card>

      <div class="planner__main">
        <v-card
          variant="outlined"
          class="mb-4"
          data-testid="planner-result"
        >
          <v-card-text>
            <h2 class="planner__heading">
              {{ applied ? 'Applied' : preview ? 'Preview' : 'Result' }}
            </h2>
            <div
              v-if="!preview && !applied"
              class="planner__hint"
            >
              Preview shows what the plan would do without changing anything. Apply writes it as a draft; publish it per category when it looks right.
            </div>

            <template v-if="preview">
              <v-alert
                v-if="stalePreview"
                type="info"
                variant="tonal"
                density="compact"
                class="mb-3"
              >
                The schedule changed since this preview. Preview again before you apply.
              </v-alert>
              <div class="text-body-1 mb-2">
                {{ preview.assignments.length }} matches would be planned.
              </div>
              <v-chip
                v-for="[id, count] in previewByCategory"
                :key="id"
                size="small"
                class="mr-2 mb-2"
              >
                {{ categoryName(id) }}: {{ count }}
              </v-chip>
            </template>

            <div
              v-if="applied"
              class="text-body-1 mb-2"
            >
              The day's plan is now version {{ applied.venueDay.version }}.
            </div>

            <template v-if="unplaced.length > 0">
              <div class="planner__label mt-3">
                Not planned ({{ unplaced.length }})
              </div>
              <v-list
                density="compact"
                class="planner__categories"
                data-testid="planner-unplaced"
              >
                <v-list-item
                  v-for="u in unplaced"
                  :key="u.matchId"
                  :title="`${categoryName(u.categoryId)}, ${matchLabel(u.matchId)}`"
                  :subtitle="reasonText(u.reason)"
                  prepend-icon="mdi-alert-circle-outline"
                />
              </v-list>
            </template>

            <template v-if="suggestions.length > 0">
              <div class="planner__label mt-3">
                Suggestions
              </div>
              <v-list
                density="compact"
                class="planner__categories"
              >
                <v-list-item
                  v-for="line in suggestions"
                  :key="line"
                  :title="line"
                  prepend-icon="mdi-lightbulb-outline"
                  data-testid="planner-suggestion"
                />
              </v-list>
            </template>
          </v-card-text>
        </v-card>

        <v-card
          v-if="scheduleStore.venueDay"
          variant="outlined"
          class="mb-4"
          data-testid="planner-grid"
        >
          <div class="d-flex align-center flex-wrap px-4 pt-3 pb-2">
            <h2 class="planner__heading mb-0">
              {{ preview ? 'Preview' : 'Plan' }} for {{ scheduleStore.venueDay.day }}
            </h2>
            <v-spacer />
            <v-btn
              variant="text"
              size="small"
              prepend-icon="mdi-microsoft-excel"
              data-testid="planner-export"
              @click="exportDay"
            >
              Export to Excel
            </v-btn>
          </div>
          <v-card-text class="pa-0 overflow-auto">
            <ScheduleGridView
              :matches="gridMatches"
              :all-matches="matchStore.matches"
              :courts="courts"
              :venue-day="scheduleStore.venueDay"
              :ghost-ids="ghostIds"
              :get-category-name="categoryName"
              :get-participant-name="getParticipantName"
              @toggle-lock="toggleLock"
              @move="movingMatchId = $event"
            />
          </v-card-text>
        </v-card>

        <v-card
          v-if="publishRows.length > 0"
          variant="outlined"
          class="mb-4"
          data-testid="planner-publish"
        >
          <h2 class="planner__heading px-4 pt-3">
            Publish
          </h2>
          <v-list density="compact">
            <v-list-item
              v-for="row in publishRows"
              :key="row.id"
              :title="row.name"
              :subtitle="row.drafts === 0 ? 'No draft changes' : `${row.drafts} draft change${row.drafts === 1 ? '' : 's'} since the last publish`"
              :data-testid="`publish-row-${row.id}`"
            >
              <template #append>
                <v-btn
                  variant="text"
                  size="small"
                  :disabled="row.published === 0 || publishingId !== null"
                  :loading="publishingId === row.id"
                  data-testid="unpublish-btn"
                  @click="setPublished(row.id, false)"
                >
                  Unpublish
                </v-btn>
                <v-btn
                  color="primary"
                  variant="flat"
                  size="small"
                  class="ml-2"
                  :disabled="row.drafts === 0 || publishingId !== null"
                  :loading="publishingId === row.id"
                  data-testid="publish-btn"
                  @click="setPublished(row.id, true)"
                >
                  Publish
                </v-btn>
              </template>
            </v-list-item>
          </v-list>
        </v-card>

        <CourtWindowsCard
          v-if="scheduleStore.venueDay"
          :tournament-id="tournamentId"
          :day="scheduleStore.venueDay.day"
          :courts="courts"
          :venue-day="scheduleStore.venueDay"
        />
      </div>
    </div>

    <ScheduleMatchDialog
      v-if="scheduleStore.venueDay"
      v-model="showMove"
      :match="movingMatch"
      :tournament-id="tournamentId"
      :day="scheduleStore.venueDay.day"
      :courts="courts"
      :venue-day="scheduleStore.venueDay"
      :match-label="matchLabel"
      :match-duration-minutes="matchDurationMinutes"
    />
  </v-container>
</template>

<style scoped>
.planner {
  display: grid;
  gap: var(--cm-space-4);
  grid-template-columns: minmax(0, 1fr);
}

.planner__main {
  min-width: 0;
}

.planner__heading {
  margin-bottom: var(--cm-space-3);
  font-size: var(--cm-text-body);
  line-height: var(--cm-text-body-lh);
  font-weight: 600;
  color: var(--cm-ink);
}

.planner__label {
  margin-bottom: var(--cm-space-1);
  font-size: var(--cm-text-ui);
  font-weight: 600;
  color: var(--cm-ink);
}

.planner__hint {
  font-size: var(--cm-text-meta);
  line-height: var(--cm-text-meta-lh);
  color: var(--cm-muted);
}

.planner__order {
  margin-right: var(--cm-space-3);
  color: var(--cm-muted);
}

.planner__categories {
  border: 1px solid var(--cm-line);
  border-radius: var(--cm-radius-control);
}

.planner__categories :deep(.v-list-item-title),
.planner__categories :deep(.v-list-item-subtitle) {
  white-space: normal;
}

.planner__borrow {
  margin-left: var(--cm-space-6);
}

.planner__pair {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--cm-space-2);
  margin-bottom: var(--cm-space-1);
}

.planner__settings-toggle {
  display: flex;
  align-items: center;
  gap: var(--cm-space-3);
  width: 100%;
  min-height: 48px;
  padding: var(--cm-space-2) var(--cm-space-4);
  text-align: left;
  color: var(--cm-ink);
}

.planner__settings-title {
  font-size: var(--cm-text-body);
  font-weight: 600;
  white-space: nowrap;
}

.planner__settings-summary {
  flex: 1;
  min-width: 0;
  font-size: var(--cm-text-meta);
  color: var(--cm-muted);
}

.planner__settings-heading {
  display: none;
  padding: var(--cm-space-4) var(--cm-space-4) 0;
}

.planner__settings-body {
  display: none;
  padding: var(--cm-space-2) var(--cm-space-4) var(--cm-space-4);
}

.planner__settings--open .planner__settings-body {
  display: block;
}

@media (min-width: 1024px) {
  .planner {
    grid-template-columns: 300px minmax(0, 1fr);
    align-items: start;
  }

  .planner__settings-toggle {
    display: none;
  }

  .planner__settings-heading,
  .planner__settings-body {
    display: block;
  }
}
</style>
