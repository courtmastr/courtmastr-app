<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { useRoute } from 'vue-router';
import { useMatchStore } from '@/stores/matches';
import { useTournamentStore } from '@/stores/tournaments';
import { useRegistrationStore } from '@/stores/registrations';
import { useMatchScopeLabels } from '@/composables/useMatchScopeLabels';
import { buildGlobalMatchKey } from '@/features/tournaments/utils/matchDisplayIdentity';
import { useParticipantResolver } from '@/composables/useParticipantResolver';
import EmptyState from '@/components/common/EmptyState.vue';
import PageHeader from '@/components/common/PageHeader.vue';
import ScoreLine from '@/components/common/ScoreLine.vue';
import StatusChip from '@/components/common/StatusChip.vue';
import type { Court, Match } from '@/types';
import { logger } from '@/utils/logger';
import { nameById } from '@/utils/lookups';

const route = useRoute();
const matchStore = useMatchStore();
const tournamentStore = useTournamentStore();
const registrationStore = useRegistrationStore();
const { getParticipantName } = useParticipantResolver();

const tournamentId = computed(() => route.params.tournamentId as string);
const loading = ref(true);

const tournament = computed(() => tournamentStore.currentTournament);
const courts = computed(() => tournamentStore.courts);
const { getMatchScopeLabel } = useMatchScopeLabels(
  tournamentId,
  computed(() => matchStore.matches),
);

// Mirror CourtGrid's source-of-truth: iterate physical courts, find their in-progress match.
// This prevents showing stale/orphaned in_progress matches that have no assigned court.
const activeCourts = computed(() =>
  [...courts.value]
    .sort((a, b) => (a.number || 0) - (b.number || 0))
    .map((court) => ({
      court,
      match: matchStore.matches.find(
        (m) => m.courtId === court.id && m.status === 'in_progress',
      ),
    }))
    .filter((entry) => entry.match !== undefined) as { court: Court; match: Match }[]
);

const readyMatches = computed(() =>
  matchStore.matches.filter((m) => m.status === 'ready' && !m.courtId).slice(0, 5)
);

const sidesOf = (match: Match): [string, string] => [
  getParticipantName(match.participant1Id),
  getParticipantName(match.participant2Id),
];

/** Game scores for ScoreLine; the last entry is the game in play, so a finished last game opens the next at 0-0. */
const liveGamesOf = (match: Match): Array<readonly [number, number]> => {
  const scores = match.scores ?? [];
  const games = scores.map((game) => [game.score1, game.score2] as const);
  if (scores.length === 0 || scores[scores.length - 1].isComplete) games.push([0, 0] as const);
  return games;
};

function getCategoryName(categoryId: string): string {
  return nameById(tournamentStore.categories, categoryId, 'Match');
}

function getMatchMetaLabel(match: Match): string {
  const scopeLabel = getMatchScopeLabel(match);
  return scopeLabel ? `${getCategoryName(match.categoryId)} · ${scopeLabel}` : getCategoryName(match.categoryId);
}


onMounted(async () => {
  try {
    loading.value = true;
    await tournamentStore.fetchTournament(tournamentId.value);
    tournamentStore.subscribeTournament(tournamentId.value);
    matchStore.subscribeAllMatches(tournamentId.value);
    registrationStore.subscribeRegistrations(tournamentId.value);
    registrationStore.subscribePlayers(tournamentId.value);
  } catch (err) {
    logger.error('Error loading live scoreboard:', err);
  } finally {
    loading.value = false;
  }
});

onUnmounted(() => {
  tournamentStore.unsubscribeAll();
  matchStore.unsubscribeAll();
  registrationStore.unsubscribeAll();
});
</script>

<template>
  <v-container
    fluid
    class="pa-4"
  >
    <PageHeader
      title="Live view"
      :context="tournament?.name"
    >
      <template #status>
        <StatusChip
          :tone="activeCourts.length ? 'live' : 'neutral'"
          :label="`${activeCourts.length} live`"
          :dot="activeCourts.length > 0"
          :pulse="activeCourts.length > 0"
          data-testid="live-view-live-count"
        />
        <StatusChip
          v-if="readyMatches.length"
          tone="ready"
          :label="`${readyMatches.length} up next`"
        />
      </template>
    </PageHeader>

    <div
      v-if="loading"
      class="d-flex justify-center align-center py-12"
    >
      <v-progress-circular
        indeterminate
        color="primary"
        size="48"
      />
    </div>

    <template v-else>
      <template v-if="activeCourts.length > 0">
        <h2 class="live-view__heading">
          In progress
        </h2>

        <v-row>
          <v-col
            v-for="{ court, match } in activeCourts"
            :key="`live-${court.id}`"
            cols="12"
            md="6"
            lg="4"
          >
            <v-card
              class="live-view__card"
              border
              flat
            >
              <v-card-text class="pa-4">
                <div class="d-flex justify-space-between align-center mb-3">
                  <div>
                    <div class="live-view__court">
                      Court {{ court.number }}
                    </div>
                    <div class="live-view__meta">
                      {{ getMatchMetaLabel(match) }}
                    </div>
                  </div>
                  <StatusChip
                    tone="live"
                    label="Live"
                    dot
                    pulse
                  />
                </div>

                <ScoreLine
                  :sides="sidesOf(match)"
                  :games="liveGamesOf(match)"
                  live
                />
              </v-card-text>
            </v-card>
          </v-col>
        </v-row>
      </template>

      <EmptyState
        v-else
        icon="mdi-scoreboard-outline"
        title="No live matches right now"
        message="Matches appear here once they start."
      />

      <template v-if="readyMatches.length > 0">
        <h2 class="live-view__heading mt-6">
          Up next
        </h2>

        <v-row>
          <v-col
            v-for="match in readyMatches"
            :key="`ready-${buildGlobalMatchKey(match)}`"
            cols="12"
            md="6"
            lg="4"
          >
            <v-card
              class="live-view__card"
              border
              flat
            >
              <v-card-text class="pa-4">
                <div class="live-view__meta mb-2">
                  {{ getMatchMetaLabel(match) }}
                </div>
                <div class="live-view__name">
                  {{ sidesOf(match)[0] }}
                </div>
                <div class="live-view__meta my-1">
                  vs
                </div>
                <div class="live-view__name">
                  {{ sidesOf(match)[1] }}
                </div>
              </v-card-text>
            </v-card>
          </v-col>
        </v-row>
      </template>
    </template>
  </v-container>
</template>

<style scoped>
.live-view__heading {
  margin-bottom: var(--cm-space-3);
  font-size: var(--cm-text-ui);
  font-weight: 600;
  color: var(--cm-muted);
}

.live-view__card {
  background: var(--cm-surface);
  border-color: var(--cm-line);
  border-radius: var(--cm-radius-card);
}

.live-view__card :deep(.score-line__name) {
  overflow: visible;
  text-overflow: clip;
  white-space: normal;
}

.live-view__court {
  font-family: var(--cm-font-display);
  font-size: var(--cm-text-body);
  font-weight: 600;
  color: var(--cm-ink);
}

.live-view__meta {
  font-size: var(--cm-text-meta);
  color: var(--cm-muted);
}

.live-view__name {
  font-size: var(--cm-text-ui);
  font-weight: 600;
  color: var(--cm-ink);
}
</style>
