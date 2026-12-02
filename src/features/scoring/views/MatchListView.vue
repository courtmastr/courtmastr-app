<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useDisplay } from 'vuetify';
import { useMatchStore } from '@/stores/matches';
import { useTournamentStore } from '@/stores/tournaments';
import { useRegistrationStore } from '@/stores/registrations';
import { useNotificationStore } from '@/stores/notifications';
import { useVolunteerAccessStore } from '@/stores/volunteerAccess';
import { useAuthStore } from '@/stores/auth';
import { useParticipantResolver } from '@/composables/useParticipantResolver';
import FilterBar from '@/components/common/FilterBar.vue';
import ManualScoreDialog from '@/features/tournaments/dialogs/ManualScoreDialog.vue';
import ScoreCorrectionDialog from '@/features/scoring/components/ScoreCorrectionDialog.vue';
import type { Match } from '@/types';
import { resolveMatchScoringConfig } from '@courtmastr/domain';
import { nameById } from '@/utils/lookups';
import { opensRallyPad, rallyPadRoute } from '@/features/scoring/utils/scoreEntry';

const route = useRoute();
const router = useRouter();
const matchStore = useMatchStore();
const tournamentStore = useTournamentStore();
const registrationStore = useRegistrationStore();
const notificationStore = useNotificationStore();
const volunteerAccessStore = useVolunteerAccessStore();
const authStore = useAuthStore();
const { getParticipantName } = useParticipantResolver();

// Names come with every match in the list (all roles); the roster is only a fallback for organizers, who may read
// it. Scorekeepers and PIN volunteers never request /players or /registrations (#301, T-39).
const participantName = (match: Match, slot: 1 | 2): string => {
  const name = slot === 1 ? match.participant1Name : match.participant2Name;
  return name || getParticipantName(slot === 1 ? match.participant1Id : match.participant2Id);
};
// Corrections of finished matches stay with organizers and club admins (PD-7); the API enforces the same.
const canCorrect = computed(() => authStore.isOrganizer && !isVolunteerScorekeeperMode.value);

// Search and filter state
const searchQuery = ref('');
const selectedRound = ref<number | null>(null);
const selectedCategory = ref<string>('all');
const selectedStatus = ref<string>('all');
const selectedCourt = ref<string>('all');
const selectedSort = ref<string>('round_asc');
const selectedMatch = ref<Match | null>(null);
const showManualScoreDialog = ref(false);
const showCorrectionDialog = ref(false);

const tournamentId = computed(() => route.params.tournamentId as string);
const tournament = computed(() => tournamentStore.currentTournament);
const courts = computed(() => tournamentStore.courts);
const allMatches = computed(() => matchStore.matches);
// Filters start open on wide screens and folded on phones (#254).
const { xs: isPhone } = useDisplay();
const showFilters = ref(!isPhone.value);
const isVolunteerScorekeeperMode = computed(() => (
  route.meta.volunteerRole === 'scorekeeper' &&
  volunteerAccessStore.hasValidSession(tournamentId.value, 'scorekeeper')
));
const totalCompletedMatches = computed(() => allMatches.value.filter((match) => (
  match.status === 'completed' || match.status === 'walkover'
)));
const selectedMatchScoringConfig = computed(() => {
  const category = tournamentStore.categories.find((item) => item.id === selectedMatch.value?.categoryId);
  return resolveMatchScoringConfig(
    tournament.value?.settings,
    category,
    selectedMatch.value?.stageId
  );
});

onMounted(async () => {
  if (!tournament.value) {
    await tournamentStore.fetchTournament(tournamentId.value);
  }
  tournamentStore.subscribeTournament(tournamentId.value);
  matchStore.subscribeMatches(tournamentId.value);
  if (authStore.isOrganizer) {
    await registrationStore.fetchRegistrations(tournamentId.value);
    await registrationStore.fetchPlayers(tournamentId.value);
  }
});

onUnmounted(() => {
  matchStore.unsubscribeAll();
  tournamentStore.unsubscribeAll();
});

function getCourtName(courtId: string | undefined): string {
  if (!courtId) return 'Not assigned';
  return nameById(courts.value, courtId, 'Unknown');
}

function getCategoryName(categoryId: string | undefined): string {
  if (!categoryId) return 'General';
  return nameById(tournamentStore.categories, categoryId, 'Event');
}

function openScoreDialog(match: Match): void {
  if (!match.participant1Id || !match.participant2Id) {
    notificationStore.showToast('error', 'Cannot score this match until both participants are assigned');
    return;
  }

  selectedMatch.value = match;

  if (match.status === 'completed' || match.status === 'walkover') {
    if (canCorrect.value) showCorrectionDialog.value = true;
    return;
  }

  if (isVolunteerScorekeeperMode.value) {
    router.push({
      name: 'volunteer-scoring-match',
      params: {
        tournamentId: tournamentId.value,
        matchId: match.id,
      },
      query: {
        ...(match.categoryId ? { category: match.categoryId } : {}),
        ...(match.levelId ? { level: match.levelId } : {}),
      },
    });
    return;
  }

  // Signed-in scorers: a match in play opens the rally pad; one not yet started keeps the start flow (PR 5b).
  if (opensRallyPad(match)) {
    void router.push(rallyPadRoute(tournamentId.value, match));
    return;
  }

  showManualScoreDialog.value = true;
}

/** "Enter final score" on a match in play: staff only (the same people who may correct a result). */
function openFinalScoreDialog(match: Match): void {
  selectedMatch.value = match;
  showManualScoreDialog.value = true;
}

const roundOptions = computed(() => {
  const rounds = new Set<number>();
  matchStore.matches.forEach((m) => rounds.add(m.round));
  return [
    { title: 'All Rounds', value: null },
    ...Array.from(rounds).sort((a, b) => a - b).map((round) => ({ title: `Round ${round}`, value: round })),
  ];
});

const categoryOptions = computed(() => [
  { title: 'All Categories', value: 'all' },
  ...tournamentStore.categories.map((category) => ({ title: category.name, value: category.id })),
]);

const statusOptions = [
  { title: 'All Statuses', value: 'all' },
  { title: 'Scheduled', value: 'scheduled' },
  { title: 'Ready', value: 'ready' },
  { title: 'In Progress', value: 'in_progress' },
  { title: 'Completed', value: 'completed' },
  { title: 'Walkover', value: 'walkover' },
  { title: 'Cancelled', value: 'cancelled' },
];

const courtOptions = computed(() => [
  { title: 'All Courts', value: 'all' },
  ...courts.value.map((court) => ({ title: court.name, value: court.id })),
]);

const sortOptions = [
  { title: 'Round (Asc)', value: 'round_asc' },
  { title: 'Round (Desc)', value: 'round_desc' },
  { title: 'Match Number (Asc)', value: 'match_number_asc' },
  { title: 'Match Number (Desc)', value: 'match_number_desc' },
  { title: 'Category (A-Z)', value: 'category_asc' },
  { title: 'Court (A-Z)', value: 'court_asc' },
  { title: 'Status (A-Z)', value: 'status_asc' },
];

const hasActiveFilters = computed(() => (
  Boolean(searchQuery.value.trim()) ||
  selectedRound.value !== null ||
  selectedCategory.value !== 'all' ||
  selectedStatus.value !== 'all' ||
  selectedCourt.value !== 'all' ||
  selectedSort.value !== 'round_asc'
));

function compareMatches(a: Match, b: Match): number {
  switch (selectedSort.value) {
    case 'round_desc':
      return b.round - a.round || b.matchNumber - a.matchNumber;
    case 'match_number_asc':
      return a.matchNumber - b.matchNumber || a.round - b.round;
    case 'match_number_desc':
      return b.matchNumber - a.matchNumber || b.round - a.round;
    case 'category_asc':
      return getCategoryName(a.categoryId).localeCompare(getCategoryName(b.categoryId));
    case 'court_asc':
      return getCourtName(a.courtId).localeCompare(getCourtName(b.courtId));
    case 'status_asc':
      return a.status.localeCompare(b.status);
    case 'round_asc':
    default:
      return a.round - b.round || a.matchNumber - b.matchNumber;
  }
}

const filteredMatches = computed(() => {
  const query = searchQuery.value.trim().toLowerCase();
  const filtered = allMatches.value.filter((match) => {
    if (query) {
      const matchIdMatch = match.id.toLowerCase().includes(query);
      const matchNumberMatch = match.matchNumber.toString().includes(query);
      const participant1Match = participantName(match, 1).toLowerCase().includes(query);
      const participant2Match = participantName(match, 2).toLowerCase().includes(query);
      if (!matchIdMatch && !matchNumberMatch && !participant1Match && !participant2Match) {
        return false;
      }
    }

    if (selectedRound.value !== null && match.round !== selectedRound.value) {
      return false;
    }

    if (selectedCategory.value !== 'all' && match.categoryId !== selectedCategory.value) {
      return false;
    }

    if (selectedStatus.value !== 'all' && match.status !== selectedStatus.value) {
      return false;
    }

    if (selectedCourt.value !== 'all' && match.courtId !== selectedCourt.value) {
      return false;
    }

    return true;
  });

  return filtered.sort(compareMatches);
});

const filteredInProgressMatches = computed(() =>
  filteredMatches.value.filter((match) => match.status === 'in_progress')
);

const filteredReadyMatches = computed(() =>
  filteredMatches.value.filter((match) => match.status === 'ready')
);

/** Both players known: the match can be called (#254). */
const hasBothParticipants = (match: Match): boolean => Boolean(match.participant1Id && match.participant2Id);

const filteredScheduledMatches = computed(() =>
  filteredMatches.value.filter((match) => match.status === 'scheduled' && hasBothParticipants(match))
);

/** Scheduled matches still waiting for a winner from an earlier round: collapsed under "Not ready". */
const notReadyMatches = computed(() =>
  filteredMatches.value.filter((match) => match.status === 'scheduled' && !hasBothParticipants(match))
);

const filteredCompletedMatches = computed(() =>
  filteredMatches.value.filter((match) => match.status === 'completed' || match.status === 'walkover')
);

const hasFilteredResults = computed(() => (
  filteredInProgressMatches.value.length > 0 ||
  filteredReadyMatches.value.length > 0 ||
  filteredScheduledMatches.value.length > 0 ||
  notReadyMatches.value.length > 0 ||
  filteredCompletedMatches.value.length > 0
));

function clearFilters() {
  searchQuery.value = '';
  selectedRound.value = null;
  selectedCategory.value = 'all';
  selectedStatus.value = 'all';
  selectedCourt.value = 'all';
  selectedSort.value = 'round_asc';
}
</script>

<template>
  <v-container
    fluid
    class="scorer-match-list pa-0"
  >
    <div class="scorer-match-list__content px-3 px-sm-6 py-5">
      <!-- One title line and one row of counts (#254, #256); the first scorable match follows. -->
      <div class="scorer-match-list__header d-flex align-center ga-2 mb-2">
        <v-btn
          icon="mdi-arrow-left"
          variant="text"
          size="small"
          aria-label="Back to previous page"
          @click="router.back()"
        />
        <div class="flex-grow-1 min-width-0">
          <h1 class="text-h6 font-weight-bold mb-0">
            Score matches
          </h1>
          <div class="text-caption text-medium-emphasis text-truncate">
            {{ tournament?.name }}
          </div>
        </div>
        <v-btn
          variant="text"
          size="small"
          prepend-icon="mdi-filter-variant"
          :aria-expanded="showFilters"
          data-testid="toggle-filters"
          @click="showFilters = !showFilters"
        >
          Filters
        </v-btn>
      </div>
      <div class="d-flex align-center ga-2 flex-wrap mb-4 scorer-match-list__live-pills">
        <v-chip
          size="small"
          color="success"
          variant="tonal"
        >
          {{ filteredInProgressMatches.length }} live
        </v-chip>
        <v-chip
          size="small"
          color="warning"
          variant="tonal"
        >
          {{ filteredReadyMatches.length }} ready
        </v-chip>
        <v-chip
          size="small"
          variant="outlined"
        >
          {{ filteredScheduledMatches.length }} scheduled
        </v-chip>
        <v-chip
          size="small"
          variant="outlined"
        >
          {{ filteredCompletedMatches.length }} done
        </v-chip>
      </div>

      <v-card
        v-if="showFilters"
        class="scorer-match-list__filters mb-4"
        elevation="0"
      >
        <v-card-text class="pa-3 pa-sm-4">
          <filter-bar
            :search="searchQuery"
            :category="selectedCategory"
            :status="selectedStatus"
            :court="selectedCourt"
            :sort="selectedSort"
            :enable-category="true"
            :enable-status="true"
            :enable-court="true"
            :category-options="categoryOptions"
            :status-options="statusOptions"
            :court-options="courtOptions"
            :sort-options="sortOptions"
            search-label="Search"
            search-placeholder="Search by match ID, number, or participant"
            :has-active-filters="hasActiveFilters"
            @update:search="searchQuery = $event"
            @update:category="selectedCategory = $event || 'all'"
            @update:status="selectedStatus = $event || 'all'"
            @update:court="selectedCourt = $event || 'all'"
            @update:sort="selectedSort = $event || 'round_asc'"
            @clear="clearFilters"
          >
            <template #extra>
              <v-col
                cols="12"
                sm="6"
                md="2"
              >
                <v-select
                  v-model="selectedRound"
                  :items="roundOptions"
                  item-title="title"
                  item-value="value"
                  label="Round"
                  density="compact"
                  variant="outlined"
                  hide-details
                />
              </v-col>
            </template>
          </filter-bar>
        </v-card-text>
      </v-card>

      <!-- In Progress Matches -->
      <v-card
        v-if="filteredInProgressMatches.length > 0"
        class="mb-4 scorer-section scorer-section--in-progress"
        elevation="0"
      >
        <v-card-title>
          <v-icon
            start
            color="success"
          >
            mdi-play-circle
          </v-icon>
          In Progress
          <v-chip
            size="small"
            color="success"
            class="ml-2"
          >
            {{ filteredInProgressMatches.length }}
          </v-chip>
        </v-card-title>
        <v-list class="scorer-section__list">
          <v-list-item
            v-for="match in filteredInProgressMatches"
            :key="match.id"
            class="match-item match-item--actions"
            @click="openScoreDialog(match)"
          >
            <template #prepend>
              <v-avatar
                color="success"
                size="40"
              >
                <span class="text-body-2">{{ match.matchNumber }}</span>
              </v-avatar>
            </template>

            <v-list-item-title>
              {{ participantName(match, 1) }}
              <span class="text-grey mx-2">vs</span>
              {{ participantName(match, 2) }}
            </v-list-item-title>

            <v-list-item-subtitle>
              {{ getCourtName(match.courtId) }} | Round {{ match.round }}
              <span
                v-if="match.scores.length > 0"
                class="ml-2"
              >
                Score: {{ match.scores.map((s: any) => `${s.score1}-${s.score2}`).join(', ') }}
              </span>
            </v-list-item-subtitle>

            <template #append>
              <v-btn
                v-if="canCorrect"
                variant="text"
                size="small"
                class="mr-1"
                data-testid="match-enter-final-score"
                @click.stop="openFinalScoreDialog(match)"
              >
                Enter final score
              </v-btn>
              <v-btn
                color="success"
                variant="tonal"
                size="small"
                @click.stop="openScoreDialog(match)"
              >
                Score
              </v-btn>
            </template>
          </v-list-item>
        </v-list>
      </v-card>

      <!-- Ready Matches -->
      <v-card
        v-if="filteredReadyMatches.length > 0"
        class="mb-4 scorer-section scorer-section--ready"
        elevation="0"
      >
        <v-card-title>
          <v-icon
            start
            color="warning"
          >
            mdi-clock-outline
          </v-icon>
          Ready to Play
          <v-chip
            size="small"
            color="warning"
            class="ml-2"
          >
            {{ filteredReadyMatches.length }}
          </v-chip>
        </v-card-title>
        <v-list class="scorer-section__list">
          <v-list-item
            v-for="match in filteredReadyMatches"
            :key="match.id"
            class="match-item"
            @click="openScoreDialog(match)"
          >
            <template #prepend>
              <v-avatar
                color="warning"
                size="40"
              >
                <span class="text-body-2">{{ match.matchNumber }}</span>
              </v-avatar>
            </template>

            <v-list-item-title>
              {{ participantName(match, 1) }}
              <span class="text-grey mx-2">vs</span>
              {{ participantName(match, 2) }}
            </v-list-item-title>

            <v-list-item-subtitle>
              {{ getCourtName(match.courtId) }} | Round {{ match.round }}
            </v-list-item-subtitle>

            <template #append>
              <v-btn
                color="warning"
                variant="tonal"
                size="small"
                @click.stop="openScoreDialog(match)"
              >
                Score
              </v-btn>
            </template>
          </v-list-item>
        </v-list>
      </v-card>

      <!-- Scheduled Matches -->
      <v-card
        v-if="filteredScheduledMatches.length > 0"
        class="mb-4 scorer-section scorer-section--scheduled"
        elevation="0"
      >
        <v-card-title>
          <v-icon
            start
            color="info"
          >
            mdi-calendar-clock
          </v-icon>
          Scheduled
          <v-chip
            size="small"
            color="info"
            class="ml-2"
          >
            {{ filteredScheduledMatches.length }}
          </v-chip>
        </v-card-title>
        <v-list class="scorer-section__list">
          <v-list-item
            v-for="match in filteredScheduledMatches"
            :key="match.id"
            class="match-item"
          >
            <template #prepend>
              <v-avatar
                color="info"
                size="40"
              >
                <span class="text-body-2">{{ match.matchNumber }}</span>
              </v-avatar>
            </template>

            <v-list-item-title>
              {{ participantName(match, 1) }}
              <span class="text-grey mx-2">vs</span>
              {{ participantName(match, 2) }}
            </v-list-item-title>

            <v-list-item-subtitle>
              Round {{ match.round }}
              <span
                v-if="match.scheduledTime"
                class="ml-2"
              >
                | {{ new Date(match.scheduledTime).toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'}) }}
              </span>
            </v-list-item-subtitle>
          </v-list-item>
        </v-list>
      </v-card>

      <!-- Not ready: waiting for players from earlier rounds -->
      <v-expansion-panels
        v-if="notReadyMatches.length > 0"
        class="mb-4 scorer-section"
        flat
      >
        <v-expansion-panel data-testid="not-ready-matches">
          <v-expansion-panel-title>
            Not ready ({{ notReadyMatches.length }})
          </v-expansion-panel-title>
          <v-expansion-panel-text>
            <v-list
              density="compact"
              class="scorer-section__list"
            >
              <v-list-item
                v-for="match in notReadyMatches"
                :key="match.id"
                :title="`Match ${match.matchNumber} · Round ${match.round}`"
                :subtitle="`${participantName(match, 1)} vs ${participantName(match, 2)}`"
              />
            </v-list>
          </v-expansion-panel-text>
        </v-expansion-panel>
      </v-expansion-panels>

      <!-- Completed Matches -->
      <v-card
        v-if="filteredCompletedMatches.length > 0"
        class="mb-4 scorer-section scorer-section--completed"
        elevation="0"
      >
        <v-card-title>
          <v-icon
            start
            color="grey"
          >
            mdi-check-circle
          </v-icon>
          Completed
          <v-chip
            size="small"
            color="grey"
            class="ml-2"
          >
            {{ filteredCompletedMatches.length }}
          </v-chip>
          <span
            v-if="filteredCompletedMatches.length !== totalCompletedMatches.length"
            class="text-caption text-grey ml-2"
          >
            (filtered from {{ totalCompletedMatches.length }})
          </span>
        </v-card-title>
        <p
          v-if="isVolunteerScorekeeperMode"
          class="text-body-2 text-medium-emphasis px-4 mb-0"
          data-testid="pin-ask-organizer"
        >
          Need to fix a result or record a walkover? Ask the organizer.
        </p>
        <v-list class="scorer-section__list">
          <v-list-item
            v-for="match in filteredCompletedMatches"
            :key="match.id"
            class="match-item"
            @click="openScoreDialog(match)"
          >
            <template #prepend>
              <v-avatar
                color="grey-darken-2"
                size="48"
              >
                <span class="text-caption font-weight-bold">#{{ match.matchNumber }}</span>
              </v-avatar>
            </template>

            <v-list-item-title class="d-flex align-center flex-wrap gap-2">
              <span>{{ participantName(match, 1) }}</span>
              <span class="text-grey">vs</span>
              <span>{{ participantName(match, 2) }}</span>
            </v-list-item-title>

            <v-list-item-subtitle class="mt-1">
              <div class="d-flex align-center flex-wrap gap-2">
                <v-chip
                  size="x-small"
                  color="info"
                  variant="tonal"
                >
                  {{ getCategoryName(match.categoryId) }}
                </v-chip>
                <v-chip
                  size="x-small"
                  color="secondary"
                  variant="tonal"
                >
                  Round {{ match.round }}
                </v-chip>
              </div>
              <div class="mt-1 d-flex align-center">
                <span class="text-success font-weight-medium">
                  Winner: {{ match.winnerId === match.participant1Id ? participantName(match, 1) : participantName(match, 2) }}
                </span>
                <span
                  v-if="match.score || match.scores.length > 0"
                  class="ml-3 text-grey"
                >
                  Score: {{ match.score || match.scores.map((s: any) => `${s.score1}-${s.score2}`).join(', ') }}
                </span>
              </div>
            </v-list-item-subtitle>

            <template
              v-if="canCorrect"
              #append
            >
              <v-btn
                color="warning"
                variant="tonal"
                min-height="44"
                prepend-icon="mdi-pencil"
                @click.stop="openScoreDialog(match)"
              >
                Correct
              </v-btn>
            </template>
          </v-list-item>
        </v-list>
      </v-card>

      <!-- No Filtered Results -->
      <v-card
        v-if="allMatches.length > 0 && !hasFilteredResults"
        class="text-center py-8 scorer-match-list__empty"
        elevation="0"
      >
        <v-icon
          size="48"
          color="grey-lighten-1"
        >
          mdi-filter-off
        </v-icon>
        <h3 class="text-h6 mt-4">
          No matches match your filters
        </h3>
        <p class="text-body-2 text-grey mt-2">
          Try adjusting your search or filters.
        </p>
        <v-btn
          color="primary"
          class="mt-4"
          @click="clearFilters"
        >
          Clear Filters
        </v-btn>
      </v-card>

      <!-- Empty State -->
      <v-card
        v-if="allMatches.length === 0"
        class="text-center py-12 scorer-match-list__empty"
        elevation="0"
      >
        <v-icon
          size="64"
          color="grey-lighten-1"
        >
          mdi-tournament
        </v-icon>
        <h3 class="text-h6 mt-4">
          No matches available
        </h3>
        <p class="text-body-2 text-grey mt-2">
          There are no matches ready to be scored at this time.
        </p>
      </v-card>

      <ManualScoreDialog
        v-if="tournament"
        v-model="showManualScoreDialog"
        :match="selectedMatch"
        :tournament-id="tournamentId"
        :tournament="tournament"
        :categories="tournamentStore.categories"
        @saved="showManualScoreDialog = false"
      />

      <ScoreCorrectionDialog
        v-if="canCorrect"
        v-model="showCorrectionDialog"
        :match="selectedMatch"
        :tournament-id="tournamentId"
        :category-id="selectedMatch?.categoryId"
        :scoring-config="selectedMatchScoringConfig"
        @corrected="showCorrectionDialog = false"
      />
    </div>
  </v-container>
</template>

<style scoped>
.scorer-match-list {
  position: relative;
  min-height: 100vh;
  overflow: hidden;
  background: var(--cm-bg);
}

.scorer-match-list__content {
  position: relative;
  z-index: 1;
  max-width: 1460px;
  margin: 0 auto;
}

.scorer-match-list__filters {
  border: 1px solid var(--cm-line);
  border-radius: var(--cm-radius-card);
  background: var(--cm-surface);
}

.scorer-section {
  border: 1px solid var(--cm-line);
  border-radius: var(--cm-radius-card);
  background: var(--cm-surface);
  overflow: hidden;
}

.scorer-section--in-progress {
  border-color: var(--cm-live);
}

.scorer-section--ready {
  border-color: var(--cm-ready);
}

.scorer-section--scheduled {
  border-color: var(--cm-line);
}

.scorer-section__list {
  background: transparent;
}

.match-item {
  margin: 4px 8px;
  border-radius: var(--cm-radius-control);
  cursor: pointer;
  transition: background-color 150ms ease;
}

.match-item:hover {
  background-color: var(--cm-primary-tint);
}

.scorer-match-list__empty {
  border: 1px solid var(--cm-line);
  border-radius: var(--cm-radius-card);
  background: var(--cm-surface);
}

@media (max-width: 960px) {
  .match-item {
    margin: 4px 6px;
  }
}

/* Names are never cut: they wrap, and on a phone the row's actions move under them. */
.match-item :deep(.v-list-item-title) {
  white-space: normal;
}

@media (max-width: 599px) {
  .match-item {
    margin: 4px;
  }

  .match-item--actions {
    grid-template-areas: "prepend content" "prepend append";
    grid-template-columns: max-content 1fr;
  }

  .match-item--actions :deep(.v-list-item__append) {
    justify-self: start;
    margin-top: var(--cm-space-2);
  }
}
</style>
