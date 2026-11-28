<script setup lang="ts">
import { ref, computed, onMounted, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useDisplay } from 'vuetify';
import { useTournamentStore } from '@/stores/tournaments';
import { useLeaderboard } from '@/composables/useLeaderboard';
import type { LeaderboardOptions, LeaderboardPhaseScope } from '@/types/leaderboard';
import { RANKING_PRESETS } from '@courtmastr/domain';
import LeaderboardSummary from '@/components/leaderboard/LeaderboardSummary.vue';
import LeaderboardFilters from '@/components/leaderboard/LeaderboardFilters.vue';
import LeaderboardTable from '@/components/leaderboard/LeaderboardTable.vue';
import LeaderboardExplainer from '@/components/leaderboard/LeaderboardExplainer.vue';
import { NAVIGATION_ICONS } from '@/constants/navigationIcons';

const route = useRoute();
const router = useRouter();
const tournamentStore = useTournamentStore();

const tournamentId = computed(() => route.params.tournamentId as string);
const categoryId = computed(() => route.params.categoryId as string | undefined);

const isTournamentWide = computed(() => !categoryId.value);
const showBwfDialog = ref(false);
const { xs } = useDisplay();

// #295: the tournament leaderboard shows one event by default; "All events" keeps the combined list.
const ALL_EVENTS = 'all';
const selectedEvent = ref<string>((route.query.event as string) || '');
const eventOptions = computed(() =>
  [...tournamentStore.categories]
    .map((category) => ({ value: category.id, title: category.name }))
);
const isAllEvents = computed(() => isTournamentWide.value && selectedEvent.value === ALL_EVENTS);
/** The event whose ranking is shown: the route's category, or the chosen event on the tournament page. */
const shownCategoryId = computed<string | undefined>(() => {
  if (!isTournamentWide.value) return categoryId.value;
  return selectedEvent.value && selectedEvent.value !== ALL_EVENTS ? selectedEvent.value : undefined;
});
const updatedAtLabel = computed(() =>
  leaderboard.value
    ? new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(leaderboard.value.generatedAt)
    : ''
);

// URL-persisted: scope (?scope=pool|category|tournament)
const selectedPhaseScope = ref<LeaderboardPhaseScope>(
  (route.query.scope as LeaderboardPhaseScope) || 'tournament'
);

const { leaderboard, stage, error, generate, exportData } = useLeaderboard();

// Local filter state — search is URL-persisted (?q=)
const activeFilters = ref<LeaderboardOptions & { search?: string }>({
  search: (route.query.q as string) || undefined,
});

const filteredEntries = computed(() => {
  if (!leaderboard.value) return [];
  let entries = leaderboard.value.entries;

  const { search, includeEliminated, minimumMatches, categoryIds } = activeFilters.value;

  if (search) {
    const q = search.toLowerCase();
    entries = entries.filter((e) => e.participantName.toLowerCase().includes(q));
  }
  if (includeEliminated === false) {
    entries = entries.filter((e) => !e.eliminated);
  }
  if (minimumMatches) {
    entries = entries.filter((e) => e.matchesPlayed >= minimumMatches);
  }
  if (categoryIds?.length) {
    entries = entries.filter((e) => categoryIds.includes(e.categoryId));
  }

  return entries;
});

const categoryOptions = computed(() =>
  leaderboard.value?.categories?.map((c) => ({
    categoryId: c.categoryId,
    categoryName: c.categoryName,
  })) ?? []
);

const activeCategory = computed(() => {
  if (!categoryId.value) return null;
  return tournamentStore.categories.find((category) => category.id === categoryId.value) ?? null;
});

const supportsPoolScope = computed(() =>
  !isTournamentWide.value && activeCategory.value?.format === 'pool_to_elimination'
);

const isLoading = computed(() =>
  stage.value === 'fetching' || stage.value === 'calculating' || stage.value === 'sorting'
);

const activePresetLabel = computed(() => {
  if (!leaderboard.value) return null;
  return RANKING_PRESETS[leaderboard.value.rankingPreset]?.label ?? leaderboard.value.rankingPreset;
});

const activeProgressionLabel = computed(() => {
  if (!leaderboard.value) return null;
  return leaderboard.value.progressionMode === 'phase_reset'
    ? 'Phase Reset'
    : 'Carry Forward';
});

function onFiltersUpdate(filters: LeaderboardOptions & { search?: string }) {
  activeFilters.value = filters;
  // Persist search to URL
  router.replace({
    query: {
      ...route.query,
      q: filters.search || undefined,
    },
  });
}

async function onRefresh() {
  await runGeneration();
}

async function onExport(format: 'csv' | 'json') {
  await exportData(format);
}

async function ensureSelectedEvent(): Promise<void> {
  if (!isTournamentWide.value) return;
  if (tournamentStore.categories.length === 0 || tournamentStore.currentTournament?.id !== tournamentId.value) {
    try {
      await tournamentStore.fetchTournament(tournamentId.value);
    } catch (err) {
      console.error('Error loading events for the leaderboard:', err);
    }
  }
  const known = selectedEvent.value === ALL_EVENTS || eventOptions.value.some((option) => option.value === selectedEvent.value);
  if (!known) selectedEvent.value = eventOptions.value[0]?.value ?? ALL_EVENTS;
}

async function selectEvent(value: string | null): Promise<void> {
  if (!value || value === selectedEvent.value) return;
  selectedEvent.value = value;
  router.replace({ query: { ...route.query, event: value } });
  await runGeneration();
}

async function runGeneration(): Promise<void> {
  if (isTournamentWide.value) {
    if (shownCategoryId.value) {
      await generate(tournamentId.value, shownCategoryId.value, { phaseScope: 'category' });
      return;
    }
    await generate(tournamentId.value, undefined, { phaseScope: 'tournament' });
    return;
  }

  await generate(tournamentId.value, categoryId.value ?? undefined, {
    phaseScope: selectedPhaseScope.value,
  });
}

async function switchPhaseScope(scope: 'pool' | 'category'): Promise<void> {
  if (!supportsPoolScope.value || selectedPhaseScope.value === scope) return;
  selectedPhaseScope.value = scope;
  // Persist scope to URL
  router.replace({
    query: {
      ...route.query,
      scope,
    },
  });
  await runGeneration();
}

watch(
  [isTournamentWide, supportsPoolScope],
  ([tournamentWide, poolSupported]) => {
    if (tournamentWide) {
      selectedPhaseScope.value = 'tournament';
      return;
    }

    if (poolSupported) {
      selectedPhaseScope.value = selectedPhaseScope.value === 'tournament'
        ? 'pool'
        : selectedPhaseScope.value;
      return;
    }

    selectedPhaseScope.value = 'category';
  },
  { immediate: true }
);

onMounted(async () => {
  await ensureSelectedEvent();
  await runGeneration();
});
</script>

<template>
  <v-container>
    <!-- Hero Header Card -->
    <div class="leaderboard-hero mb-5">
      <!-- Back button (floats top-left) -->
      <v-btn
        class="back-btn"
        variant="text"
        icon="mdi-arrow-left"
        size="small"
        aria-label="Back to previous page"
        @click="router.back()"
      />

      <!-- Icon + Title -->
      <div class="hero-content">
        <div class="hero-icon-wrap">
          <v-icon
            :icon="NAVIGATION_ICONS.leaderboard"
            size="32"
            color="white"
          />
        </div>

        <div class="hero-text">
          <h1 class="hero-title">
            Leaderboard
          </h1>
          <p
            v-if="leaderboard"
            class="hero-subtitle"
          >
            <v-icon
              size="13"
              class="mr-1"
            >
              mdi-clock-outline
            </v-icon>
            Updated {{ updatedAtLabel }}
          </p>
          <p
            v-else
            class="hero-subtitle"
          >
            Live standings &amp; rankings
          </p>
        </div>
      </div>

      <!-- Phone: Export and Refresh in one overflow menu -->
      <v-menu v-if="xs">
        <template #activator="{ props: menuProps }">
          <v-btn
            v-bind="menuProps"
            icon="mdi-dots-vertical"
            variant="text"
            size="44"
            :loading="isLoading"
            aria-label="Leaderboard actions"
          />
        </template>
        <v-list density="compact">
          <v-list-item
            prepend-icon="mdi-refresh"
            title="Refresh"
            @click="onRefresh"
          />
          <v-list-item
            v-if="leaderboard"
            prepend-icon="mdi-file-delimited"
            title="Export CSV"
            @click="onExport('csv')"
          />
          <v-list-item
            v-if="leaderboard"
            prepend-icon="mdi-code-json"
            title="Export JSON"
            @click="onExport('json')"
          />
          <v-list-item
            prepend-icon="mdi-information-outline"
            title="How ranking works"
            @click="showBwfDialog = true"
          />
        </v-list>
      </v-menu>

      <!-- Action buttons -->
      <div
        v-else
        class="hero-actions"
      >
        <v-btn
          variant="text"
          icon="mdi-information-outline"
          size="small"
          class="action-icon-btn"
          aria-label="Open leaderboard explanation"
          @click="showBwfDialog = true"
        />

        <v-menu v-if="leaderboard">
          <template #activator="{ props: menuProps }">
            <v-btn
              v-bind="menuProps"
              variant="outlined"
              prepend-icon="mdi-download"
              size="small"
              class="export-btn"
              :disabled="isLoading"
            >
              Export
            </v-btn>
          </template>
          <v-list density="compact">
            <v-list-item
              prepend-icon="mdi-file-delimited"
              title="CSV"
              @click="onExport('csv')"
            />
            <v-list-item
              prepend-icon="mdi-code-json"
              title="JSON"
              @click="onExport('json')"
            />
          </v-list>
        </v-menu>

        <v-btn
          variant="flat"
          :loading="isLoading"
          prepend-icon="mdi-refresh"
          size="small"
          class="refresh-btn"
          @click="onRefresh"
        >
          Refresh
        </v-btn>
      </div>
    </div>

    <!-- Event picker: one event by default, "All events" last -->
    <div
      v-if="isTournamentWide && eventOptions.length > 0"
      class="mb-4"
    >
      <v-chip-group
        :model-value="selectedEvent"
        mandatory
        selected-class="text-primary"
        class="leaderboard-events"
        aria-label="Event"
        @update:model-value="selectEvent"
      >
        <v-chip
          v-for="option in eventOptions"
          :key="option.value"
          :value="option.value"
          variant="outlined"
          filter
        >
          {{ option.title }}
        </v-chip>
        <v-chip
          :value="ALL_EVENTS"
          variant="outlined"
          filter
        >
          All events
        </v-chip>
      </v-chip-group>
      <p
        v-if="isAllEvents"
        class="text-caption text-medium-emphasis mt-1 mb-0"
      >
        Combined list. Ranks across different events are for reference only.
      </p>
    </div>

    <!-- Preset & Scope chips row -->
    <div class="d-flex align-center flex-wrap gap-2 mb-4">
      <!-- Pool scope toggle -->
      <template v-if="supportsPoolScope">
        <v-btn-toggle
          :model-value="selectedPhaseScope"
          density="compact"
          variant="outlined"
          color="primary"
          rounded="lg"
          mandatory
        >
          <v-btn
            value="pool"
            size="small"
            @click="switchPhaseScope('pool')"
          >
            Pool
          </v-btn>
          <v-btn
            value="category"
            size="small"
            @click="switchPhaseScope('category')"
          >
            Category
          </v-btn>
        </v-btn-toggle>
        <v-divider
          vertical
          class="mx-1"
          style="height: 20px; align-self: center;"
        />
      </template>

      <template v-if="leaderboard">
        <v-chip
          size="small"
          color="primary"
          variant="tonal"
          prepend-icon="mdi-trophy-outline"
        >
          {{ activePresetLabel }}
        </v-chip>
        <v-chip
          size="small"
          color="secondary"
          variant="tonal"
          prepend-icon="mdi-swap-horizontal"
        >
          {{ activeProgressionLabel }}
        </v-chip>
      </template>
    </div>

    <!-- Summary cards -->
    <LeaderboardSummary
      v-if="leaderboard && stage === 'done'"
      :leaderboard="leaderboard"
      :show-leader="!isAllEvents"
    />

    <!-- Filters -->
    <LeaderboardFilters
      :categories="categoryOptions"
      :tournament-wide="isAllEvents"
      @update:filters="onFiltersUpdate"
    />

    <!-- Loading skeleton -->
    <v-skeleton-loader
      v-if="isLoading"
      type="table-row@8"
      class="rounded-lg"
    />

    <!-- Error -->
    <v-alert
      v-else-if="stage === 'error'"
      type="error"
      variant="tonal"
      :text="error ?? 'Failed to generate leaderboard'"
      class="mb-4"
    />

    <!-- Table -->
    <template v-else-if="stage === 'done'">
      <LeaderboardExplainer />
      <LeaderboardTable
        :entries="filteredEntries"
        :loading="false"
        :tiebreaker-resolutions="leaderboard?.tiebreakerResolutions ?? []"
        :show-category="isAllEvents && !xs"
        :show-status="false"
        :compact="xs"
      />
      <p class="text-caption text-medium-emphasis mt-2 mb-0">
        Pts: 2 for a win, 1 for a loss played.
      </p>

      <!-- Empty state after filters -->
      <v-alert
        v-if="filteredEntries.length === 0 && leaderboard?.entries.length"
        type="info"
        variant="tonal"
        text="No participants match the current filters."
        class="mt-4"
      />

      <!-- Truly empty (no matches completed) -->
      <v-alert
        v-else-if="filteredEntries.length === 0"
        type="info"
        variant="tonal"
        class="mt-4"
      >
        <template #text>
          No results yet. Standings appear after the first finished match.
        </template>
      </v-alert>
    </template>

    <!-- Tiebreaker legend -->
    <v-expand-transition>
      <div
        v-if="stage === 'done' && leaderboard?.tiebreakerResolutions.length"
        class="mt-4"
      >
        <v-expansion-panels
          variant="accordion"
          elevation="0"
        >
          <v-expansion-panel>
            <v-expansion-panel-title class="text-caption">
              <v-icon
                icon="mdi-scale-balance"
                size="16"
                class="mr-2"
              />
              Tiebreaker resolutions ({{ leaderboard!.tiebreakerResolutions.length }})
            </v-expansion-panel-title>
            <v-expansion-panel-text>
              <v-table density="compact">
                <thead>
                  <tr>
                    <th>Rank</th>
                    <th>Method</th>
                    <th>Details</th>
                  </tr>
                </thead>
                <tbody>
                  <tr
                    v-for="r in leaderboard!.tiebreakerResolutions"
                    :key="r.tiedRank + r.step"
                  >
                    <td>#{{ r.tiedRank }}</td>
                    <td>{{ r.step.replace(/_/g, ' ') }}</td>
                    <td class="text-caption">
                      {{ r.description }}
                    </td>
                  </tr>
                </tbody>
              </v-table>
            </v-expansion-panel-text>
          </v-expansion-panel>
        </v-expansion-panels>
      </div>
    </v-expand-transition>

    <!-- BWF Tiebreaker Info Dialog -->
    <v-dialog
      v-model="showBwfDialog"
      max-width="600"
    >
      <v-card>
        <v-card-title class="text-h6 pa-4 d-flex align-center">
          <v-icon
            icon="mdi-scale-balance"
            class="mr-2"
          />
          BWF Tiebreaker Rules
          <v-spacer />
          <v-btn
            icon="mdi-close"
            variant="text"
            size="small"
            aria-label="Close BWF tiebreaker rules dialog"
            @click="showBwfDialog = false"
          />
        </v-card-title>
        <v-card-text class="pa-4">
          <p class="text-body-2 mb-4">
            Rankings are determined using <strong>BWF Article 16.2</strong> tiebreaker procedures:
          </p>
          
          <v-list
            density="compact"
            class="bg-surface-light rounded mb-4"
          >
            <v-list-item>
              <template #prepend>
                <v-avatar
                  size="24"
                  color="primary"
                  class="text-caption"
                >
                  1
                </v-avatar>
              </template>
              <v-list-item-title class="text-body-2 font-weight-medium">
                Match Points
              </v-list-item-title>
              <v-list-item-subtitle class="text-caption">
                2 points for a win, 1 point for a loss
              </v-list-item-subtitle>
            </v-list-item>
            <v-divider class="my-1" />
            <v-list-item>
              <template #prepend>
                <v-avatar
                  size="24"
                  color="primary"
                  class="text-caption"
                >
                  2
                </v-avatar>
              </template>
              <v-list-item-title class="text-body-2 font-weight-medium">
                Head-to-Head
              </v-list-item-title>
              <v-list-item-subtitle class="text-caption">
                For 2-way ties: winner of direct match ranks higher
              </v-list-item-subtitle>
            </v-list-item>
            <v-divider class="my-1" />
            <v-list-item>
              <template #prepend>
                <v-avatar
                  size="24"
                  color="primary"
                  class="text-caption"
                >
                  3
                </v-avatar>
              </template>
              <v-list-item-title class="text-body-2 font-weight-medium">
                Game Difference
              </v-list-item-title>
              <v-list-item-subtitle class="text-caption">
                For 3+ way ties: games won minus games lost
              </v-list-item-subtitle>
            </v-list-item>
            <v-divider class="my-1" />
            <v-list-item>
              <template #prepend>
                <v-avatar
                  size="24"
                  color="primary"
                  class="text-caption"
                >
                  4
                </v-avatar>
              </template>
              <v-list-item-title class="text-body-2 font-weight-medium">
                Point Difference
              </v-list-item-title>
              <v-list-item-subtitle class="text-caption">
                If still tied: total points scored minus points against
              </v-list-item-subtitle>
            </v-list-item>
            <v-divider class="my-1" />
            <v-list-item>
              <template #prepend>
                <v-avatar
                  size="24"
                  color="primary"
                  class="text-caption"
                >
                  5
                </v-avatar>
              </template>
              <v-list-item-title class="text-body-2 font-weight-medium">
                Equal Standing
              </v-list-item-title>
              <v-list-item-subtitle class="text-caption">
                If all tiebreakers exhausted: players share the same rank
              </v-list-item-subtitle>
            </v-list-item>
          </v-list>

          <v-alert
            type="info"
            variant="tonal"
            density="compact"
            class="text-caption"
          >
            <v-icon
              icon="mdi-information"
              size="16"
              class="mr-1"
            />
            Hover over column headers in the table to see what each statistic means.
          </v-alert>
        </v-card-text>
      </v-card>
    </v-dialog>
  </v-container>
</template>

<style scoped>
/* ---- Title row (#256: flat, one line, no hero card) ---- */
.leaderboard-hero {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.back-btn {
  flex-shrink: 0;
}

.hero-content {
  display: flex;
  align-items: center;
  gap: 12px;
  flex: 1;
  min-width: 0;
}

.hero-icon-wrap {
  display: none;
}

.hero-text {
  min-width: 0;
}

.hero-title {
  font-size: clamp(1.15rem, 2.2vw, 1.4rem);
  font-weight: 700;
  line-height: 1.2;
  margin: 0 0 2px;
}

.hero-subtitle {
  font-size: 0.78rem;
  color: rgba(var(--v-theme-on-surface), 0.64);
  margin: 0;
  display: flex;
  align-items: center;
}

.hero-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}
</style>
