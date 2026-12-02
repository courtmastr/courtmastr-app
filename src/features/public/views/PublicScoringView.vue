<script setup lang="ts">
import { computed, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useAuthStore } from '@/stores/auth';
import { usePwaInstallPrompt } from '@/composables/usePwaInstallPrompt';
import { usePublicPageMetadata } from '@/composables/usePublicPageMetadata';
import { usePublicTournament } from '@/composables/usePublicTournament';
import { BRAND_INSTALL_PROMPT_TITLE } from '@/constants/branding';
import TournamentPublicShell from '@/components/common/TournamentPublicShell.vue';
import LiveBadge from '@/components/common/LiveBadge.vue';
import { toDisplayMatch } from '@/features/public/utils/publicMatch';
import type { Match } from '@/types';
import { logger } from '@/utils/logger';
import { nameById } from '@/utils/lookups';

// The public scoring station lists the matches on court from the read models (live.json, courts.json). Scoring
// itself needs a credential (SEC-03): signed-in staff open the scorer, everyone else enters the scorekeeper PIN.
const route = useRoute();
const router = useRouter();
const authStore = useAuthStore();

const routeRef = computed(() => String(route.params.tournamentId ?? ''));
const { store: publicStore } = usePublicTournament(() => routeRef.value, ['live', 'courts']);

const tournament = computed(() => publicStore.tournamentModel);
const tournamentId = computed(() => publicStore.tournamentId ?? routeRef.value);
const canonicalPath = computed(() => `/tournaments/${publicStore.slug ?? routeRef.value}/score`);
const notFound = computed(() => publicStore.notFound);
const { canInstall, installApp, dismiss } = usePwaInstallPrompt();
const showInstallPrompt = computed(() => canInstall.value);

const poolLabels = computed(() => new Map(publicStore.knownMatches.map((m) => [m.id, m.poolLabel ?? null])));

// Matches on a court: in progress first, then the ones called to a court and waiting to start.
const scorableMatches = computed<Match[]>(() => {
  const byId = new Map<string, Match>();
  for (const m of publicStore.liveMatches) byId.set(m.id, toDisplayMatch(m, tournamentId.value));
  for (const court of publicStore.courts) {
    const current = court.currentMatch;
    if (current && !byId.has(current.id)) byId.set(current.id, { ...toDisplayMatch(current, tournamentId.value), courtId: court.id, courtName: court.name });
  }
  return [...byId.values()]
    .filter((m) => m.status === 'in_progress' || m.status === 'scheduled')
    .map((m) => (m.status === 'scheduled' ? { ...m, status: 'ready' as const } : m))
    .sort((a, b) => {
      if (a.status === 'in_progress' && b.status !== 'in_progress') return -1;
      if (b.status === 'in_progress' && a.status !== 'in_progress') return 1;
      return (a.courtName ?? '').localeCompare(b.courtName ?? '', undefined, { numeric: true });
    });
});
const hasLiveMatches = computed(() => scorableMatches.value.some((match) => match.status === 'in_progress'));

watch(
  [tournament, canonicalPath],
  ([activeTournament, canonical]) => {
    const tournamentName = activeTournament?.name?.trim() || 'Tournament';
    usePublicPageMetadata({
      title: `${tournamentName} Scoring`,
      description: `Live point-by-point match scoring for ${tournamentName}.`,
      canonicalPath: canonical,
    });
  },
  { immediate: true }
);

const handleInstallApp = async (): Promise<void> => {
  try {
    await installApp();
  } catch (error) {
    logger.error('Failed to trigger app install prompt:', error);
  }
};

function getCategoryName(categoryId: string): string {
  return nameById(publicStore.categories, categoryId, 'Unknown');
}

function getMatchScopeLabel(match: Match): string | null {
  return poolLabels.value.get(match.id) ?? null;
}

function getCourtName(match: Match): string {
  return match.courtName || 'Court';
}

/** Staff who may score open the scorer; everyone else signs in with the scorekeeper PIN first. */
function selectMatch(match: Match): void {
  const id = tournamentId.value;
  if (authStore.isAuthenticated && authStore.canScoreTournament(id)) {
    void router.push({ path: `/tournaments/${id}/matches/${match.id}/score`, query: match.categoryId ? { category: match.categoryId } : undefined });
    return;
  }
  void router.push({ path: `/tournaments/${id}/scoring-access`, query: { redirect: `/tournaments/${id}/scoring-kiosk/matches/${match.id}/score` } });
}
</script>

<template>
  <TournamentPublicShell
    :tournament="tournament"
    eyebrow="Public Scoring"
    page-title="Live Match Scoring"
    page-subtitle="Designed for public-facing scoring stations with large touch targets and visible tournament branding."
    fallback-icon="mdi-scoreboard"
    :max-width="960"
  >
    <template #actions>
      <LiveBadge v-if="hasLiveMatches" />
    </template>

    <template #metrics>
      <p class="text-caption text-medium-emphasis">
        Scores update automatically - no refresh needed.
      </p>
    </template>

    <v-row v-if="notFound">
      <v-col cols="12">
        <v-card class="public-scoring__surface-card">
          <v-card-text class="text-center py-8">
            <v-icon
              size="64"
              color="grey-lighten-1"
            >
              mdi-alert-circle-outline
            </v-icon>
            <h2 class="text-h6 mt-4">
              Tournament not found
            </h2>
            <p class="text-body-2 text-grey mt-2">
              This tournament does not exist or has been removed.
            </p>
          </v-card-text>
        </v-card>
      </v-col>
    </v-row>

    <template v-else>
      <div class="public-scoring-header mb-4">
        <div class="d-flex align-center justify-space-between flex-wrap ga-3">
          <div>
            <div class="text-overline public-scoring-header__eyebrow mb-1">
              Ready Queue
            </div>
            <h2 class="text-h5 font-weight-bold mb-1">
              Select a match to score
            </h2>
            <p class="text-body-2 public-scoring-header__subtitle">
              Matches appear here as soon as they are on a court. Scoring asks for a scorekeeper sign-in or PIN.
            </p>
          </div>
        </div>
      </div>

      <v-card
        v-if="showInstallPrompt"
        class="mb-4 public-scoring__surface-card"
        elevation="0"
      >
        <v-card-text class="d-flex align-center justify-space-between flex-wrap ga-3">
          <div>
            <p class="public-scoring__install-eyebrow mb-1">
              {{ BRAND_INSTALL_PROMPT_TITLE }}
            </p>
            <p class="text-body-2 text-medium-emphasis mb-0">
              Keep the scoring station one tap away for volunteers and spectators following live results.
            </p>
          </div>
          <div class="d-flex align-center ga-2">
            <v-btn
              size="small"
              color="primary"
              prepend-icon="mdi-cellphone-arrow-down"
              @click="handleInstallApp"
            >
              Install
            </v-btn>
            <v-btn
              size="small"
              variant="text"
              @click="dismiss"
            >
              Later
            </v-btn>
          </div>
        </v-card-text>
      </v-card>

      <!-- Match Selection List -->
      <v-card
        v-if="scorableMatches.length === 0"
        class="text-center py-8 public-scoring__surface-card"
      >
        <v-icon
          size="64"
          color="grey-lighten-1"
        >
          mdi-badminton
        </v-icon>
        <p class="text-body-1 text-grey mt-4">
          No matches ready to score
        </p>
        <p class="text-caption text-grey">
          Matches will appear here when assigned to a court
        </p>
      </v-card>

      <v-list
        v-else
        class="pa-0"
      >
        <v-card
          v-for="match in scorableMatches"
          :key="`scorable-${match.id}`"
          class="mb-3 public-scoring__surface-card"
          :color="match.status === 'in_progress' ? 'success-lighten-5' : undefined"
          @click="selectMatch(match)"
        >
          <v-card-item>
            <template #prepend>
              <v-avatar
                :color="match.status === 'in_progress' ? 'success' : 'primary'"
                size="48"
              >
                <v-icon v-if="match.status === 'in_progress'">
                  mdi-play
                </v-icon>
                <v-icon v-else>
                  mdi-badminton
                </v-icon>
              </v-avatar>
            </template>

            <v-card-title class="text-body-1">
              {{ match.participant1Name }}
              <span class="text-medium-emphasis mx-1">vs</span>
              {{ match.participant2Name }}
            </v-card-title>

            <v-card-subtitle>
              {{ getCategoryName(match.categoryId) }}
              <template v-if="getMatchScopeLabel(match)">
                | {{ getMatchScopeLabel(match) }}
              </template>
              | {{ getCourtName(match) }}
            </v-card-subtitle>

            <template #append>
              <div class="text-right">
                <v-chip
                  :color="match.status === 'in_progress' ? 'success' : 'warning'"
                  size="small"
                >
                  {{ match.status === 'in_progress' ? 'LIVE' : 'Ready' }}
                </v-chip>
              </div>
            </template>
          </v-card-item>
        </v-card>
      </v-list>
    </template>
  </TournamentPublicShell>
</template>

<style scoped>
.public-scoring-header {
  display: flex;
  flex-direction: column;
}

.public-scoring-header__eyebrow {
  letter-spacing: 0.14em;
  color: rgba(var(--v-theme-primary), 0.88);
}

.public-scoring-header__subtitle {
  color: rgba(var(--v-theme-on-surface), 0.7);
}

.public-scoring__surface-card {
  border: 1px solid rgba(var(--v-theme-on-surface), 0.08);
  border-radius: 24px;
  background: rgba(var(--v-theme-surface), 0.94);
  box-shadow: 0 18px 34px rgba(15, 23, 42, 0.06);
}

.public-scoring__install-eyebrow {
  font-size: 0.72rem;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: rgba(var(--v-theme-primary), 0.88);
}

/* Match Header */
.match-header {
  border: 1px solid rgba(var(--v-theme-on-surface), 0.08);
  border-radius: 8px;
  background: rgb(var(--v-theme-surface));
}

/* Games Scoreboard */
.games-scoreboard {
  background: rgb(var(--v-theme-surface));
  border: 1px solid rgba(var(--v-theme-on-surface), 0.12);
}

.games-score {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 1rem;
  margin: 0.5rem 0;
}

.game-score-number {
  font-size: 3.5rem;
  font-weight: 900;
  font-variant-numeric: tabular-nums;
  color: rgb(var(--v-theme-on-surface));
  transition: color 0.3s ease, transform 0.3s ease;
}

.game-score-number.leading {
  color: rgb(var(--v-theme-success));
  transform: scale(1.1);
}

.game-score-separator {
  font-size: 2.5rem;
  font-weight: 300;
  color: rgba(var(--v-theme-on-surface), 0.5);
}

/* Scoreboard Container */
.scoreboard-container {
  background: rgb(var(--v-theme-surface));
  border-radius: 12px;
  overflow: hidden;
}

/* Score Panels */
.score-panel {
  min-height: 280px;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  user-select: none;
  -webkit-tap-highlight-color: transparent;
  touch-action: manipulation;
  transition: transform 0.3s ease, background 0.3s ease, border-color 0.3s ease, box-shadow 0.3s ease;
  background: rgb(var(--v-theme-surface));
  border-right: 1px solid rgba(var(--v-theme-on-surface), 0.12);
  position: relative;
}

.score-panel-right {
  border-right: none;
  border-left: 1px solid rgba(var(--v-theme-on-surface), 0.12);
}

.score-panel:active {
  transform: scale(0.98);
  background: rgba(var(--v-theme-primary), 0.12);
}

.score-panel:focus-visible {
  outline: 3px solid rgba(var(--v-theme-primary), 0.6);
  outline-offset: -3px;
}

.score-panel-leading {
  background: rgba(var(--v-theme-success), 0.14);
  border-color: rgb(var(--v-theme-success));
  box-shadow: inset 0 0 0 3px rgba(var(--v-theme-success), 0.3);
}

.score-panel-updating {
  animation: scoreboardPulse 1s ease-in-out infinite;
}

@keyframes scoreboardPulse {
  0%, 100% {
    opacity: 1;
  }
  50% {
    opacity: 0.7;
  }
}

/* Score Panel Content */
.score-panel-content {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 1rem;
  padding: 1.5rem;
  width: 100%;
}

.player-name {
  font-size: 1rem;
  font-weight: 600;
  color: rgba(var(--v-theme-on-surface), 0.86);
  text-align: center;
  text-transform: uppercase;
  letter-spacing: 0.5px;
  line-height: 1.2;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
}

.score-display {
  font-size: 6rem;
  font-weight: 900;
  color: rgb(var(--v-theme-on-surface));
  line-height: 1;
  font-variant-numeric: tabular-nums;
}

.score-decrement {
  color: rgba(var(--v-theme-on-surface), 0.6);
  transition: color 0.2s ease, transform 0.2s ease, opacity 0.2s ease;
}

.score-decrement:hover:not(:disabled) {
  color: rgb(var(--v-theme-error));
  transform: scale(1.1);
}

.score-decrement:disabled {
  opacity: 0.3;
}

.success-lighten-5 {
  background-color: rgba(var(--v-theme-success), 0.05) !important;
}

.previous-games {
  background: rgb(var(--v-theme-surface));
  border: 1px solid rgba(var(--v-theme-on-surface), 0.12);
}

/* Mobile-specific improvements */
@media (max-width: 600px) {
  .score-panel {
    min-height: 240px;
  }

  .player-name {
    font-size: 0.875rem;
  }

  .score-display {
    font-size: 4.5rem;
  }

  .game-score-number {
    font-size: 3rem;
  }

  .game-score-separator {
    font-size: 2rem;
  }

  .score-decrement {
    min-width: 56px;
    min-height: 56px;
  }
}

/* Tablet adjustments */
@media (min-width: 601px) and (max-width: 960px) {
  .score-display {
    font-size: 5rem;
  }
}

@media (prefers-reduced-motion: reduce) {
  .game-score-number,
  .score-panel,
  .score-decrement {
    transition: none;
  }

  .score-panel-updating {
    animation: none;
  }
}
</style>
