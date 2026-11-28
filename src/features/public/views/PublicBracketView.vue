<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { usePublicTournament } from '@/composables/usePublicTournament';
import { usePwaInstallPrompt } from '@/composables/usePwaInstallPrompt';
import { usePublicPageMetadata } from '@/composables/usePublicPageMetadata';
import { BRAND_INSTALL_PROMPT_TITLE } from '@/constants/branding';
import TournamentPublicShell from '@/components/common/TournamentPublicShell.vue';
import PoolsTab from '@/features/public/components/snapshot/PoolsTab.vue';
import BracketTab from '@/features/public/components/snapshot/BracketTab.vue';
import type { PublicResource } from '@/stores/publicTournament';
import type { BracketSnapshot, PoolSnapshot } from '@/types';
import { logger } from '@/utils/logger';

const route = useRoute();

// The route carries a slug or a legacy tournamentId; the bracket comes from the read model
// public/t/{slug}/bracket-{categoryId}[-{levelId}].json.
const routeRef = computed(() => String(route.params.tournamentId ?? ''));
const { store: publicStore, initializing, trackMore, untrackMore } = usePublicTournament(() => routeRef.value, []);

const tournament = computed(() => publicStore.tournamentModel);
const categories = computed(() => publicStore.categories);
const loading = computed(() => initializing.value);
const notFound = computed(() => !initializing.value && publicStore.notFound);

const isEmbedMode = computed(() => route.query?.embed === 'true');
const queryCategory = computed(() => route.query?.category as string | undefined);
const queryLevel = computed(() => route.query?.level as string | undefined);

const selectedCategory = ref<string | null>(null);
const { canInstall, installApp, dismiss } = usePwaInstallPrompt();
const showInstallPrompt = computed(() => canInstall.value);
const canonicalPath = computed(() => `/tournaments/${publicStore.slug ?? routeRef.value}/bracket`);

const currentBracket = computed(() =>
  selectedCategory.value ? publicStore.bracketFor(selectedCategory.value, queryLevel.value ?? null) : null
);
const pools = computed<PoolSnapshot[]>(() => (currentBracket.value?.pools ?? []) as PoolSnapshot[]);
const bracket = computed<BracketSnapshot | undefined>(() => (currentBracket.value?.bracket ?? undefined) as BracketSnapshot | undefined);
const hasPublishedSchedule = computed(() => pools.value.length > 0 || (bracket.value?.rounds.length ?? 0) > 0);

const handleInstallApp = async (): Promise<void> => {
  try {
    await installApp();
  } catch (error) {
    logger.error('Failed to trigger app install prompt:', error);
  }
};

watch(
  [tournament, canonicalPath],
  ([activeTournament, canonical]) => {
    const tournamentName = activeTournament?.name?.trim() || 'Tournament';
    usePublicPageMetadata({
      title: `${tournamentName} Bracket`,
      description: `Live elimination and pool brackets for ${tournamentName}.`,
      canonicalPath: canonical,
    });
  },
  { immediate: true }
);

watch(categories, (list) => {
  if (list.length === 0) return;
  if (!selectedCategory.value || !list.some((c) => c.id === selectedCategory.value)) {
    selectedCategory.value = list.some((c) => c.id === queryCategory.value) ? queryCategory.value ?? null : list[0].id;
  }
}, { immediate: true });

let trackedBracket: PublicResource | null = null;
watch([selectedCategory, queryLevel], ([categoryId, levelId]) => {
  if (trackedBracket) untrackMore([trackedBracket]);
  trackedBracket = null;
  if (!categoryId) return;
  trackedBracket = { kind: 'bracket', categoryId, levelId: levelId ?? null };
  void trackMore([trackedBracket]);
}, { immediate: true });
</script>

<template>
  <!-- EMBED MODE: bare bracket + watermark, no shell -->
  <div
    v-if="isEmbedMode"
    class="embed-root"
  >
    <div
      v-if="selectedCategory && hasPublishedSchedule"
      class="public-bracket-board"
    >
      <PoolsTab
        v-if="pools.length > 0"
        :pools="pools"
      />
      <BracketTab
        v-if="bracket"
        :bracket="bracket"
      />
    </div>
    <div
      v-else-if="!selectedCategory || !hasPublishedSchedule"
      class="embed-placeholder"
    >
      <span>Bracket not yet available.</span>
    </div>
    <a
      href="https://courtmastr.com"
      target="_blank"
      rel="noopener"
      class="embed-watermark"
    >
      Powered by CourtMastr
    </a>
  </div>

  <!-- NORMAL MODE: full-page layout inside TournamentPublicShell -->
  <TournamentPublicShell
    v-else
    :tournament="tournament"
    eyebrow="Bracket View"
    page-title="Live Tournament Bracket"
    page-subtitle="Scrollable, branded bracket viewing with category and level switching."
    fallback-icon="mdi-tournament"
  >
    <v-skeleton-loader
      v-if="!tournament && !notFound"
      type="heading"
    />

    <v-row v-else-if="notFound">
      <v-col cols="12">
        <v-card class="bracket-surface-card">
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
      <v-card
        v-if="showInstallPrompt"
        class="bracket-surface-card bracket-install-card mb-4"
        elevation="0"
      >
        <v-card-text class="d-flex align-center justify-space-between flex-wrap ga-3">
          <div>
            <p class="bracket-install-card__eyebrow mb-1">
              {{ BRAND_INSTALL_PROMPT_TITLE }}
            </p>
            <p class="text-body-2 text-medium-emphasis mb-0">
              Save the public bracket to the home screen for faster re-entry between rounds.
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

      <v-card
        class="bracket-surface-card mb-4"
        elevation="0"
      >
        <v-card-text class="pa-4 pa-sm-5">
          <div class="bracket-filters">
            <div class="bracket-filters__label">
              Category
            </div>
            <div class="bracket-filters__controls">
              <v-select
                v-model="selectedCategory"
                :items="categories"
                item-title="name"
                item-value="id"
                label="Select Category"
                :loading="loading"
                variant="outlined"
                density="comfortable"
                hide-details
                style="max-width: 280px"
              />
            </div>
          </div>
        </v-card-text>
      </v-card>

      <v-card
        v-if="!hasPublishedSchedule"
        class="bracket-surface-card text-center pa-12"
        elevation="0"
      >
        <v-icon
          size="64"
          color="grey-lighten-2"
          class="mb-4"
        >
          mdi-tournament
        </v-icon>
        <div class="text-h6 text-grey">
          Bracket not yet available.
        </div>
        <div class="text-body-2 text-grey mt-2">
          Check back soon.
        </div>
      </v-card>

      <template v-else>
        <div
          v-if="selectedCategory"
          class="public-bracket-board"
        >
          <PoolsTab
            v-if="pools.length > 0"
            :pools="pools"
          />
          <BracketTab
            v-if="bracket"
            :bracket="bracket"
          />
        </div>
        <v-card
          v-else
          class="bracket-surface-card text-center pa-12"
          elevation="0"
        >
          <v-icon
            size="64"
            color="grey-lighten-2"
            class="mb-4"
          >
            mdi-tournament
          </v-icon>
          <div class="text-h6 text-grey">
            Select a category to view the bracket
          </div>
        </v-card>
      </template>
    </template>
  </TournamentPublicShell>
</template>
<style scoped>
/* The read-model pool and bracket panels are designed on the dark public surface. */
.public-bracket-board {
  background: #0f172a;
  border-radius: 24px;
  padding: 8px 0;
  overflow: hidden;
}

.opacity-80 {
  opacity: 0.8;
}

.bracket-surface-card {
  border: 1px solid rgba(var(--v-theme-on-surface), 0.08);
  border-radius: 24px;
  background: rgba(var(--v-theme-surface), 0.92);
  box-shadow: 0 18px 34px rgba(15, 23, 42, 0.06);
}

.bracket-install-card__eyebrow {
  font-size: 0.72rem;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: rgba(var(--v-theme-primary), 0.88);
}

/* Category filter bar */
.bracket-filters {
  display: flex;
  align-items: center;
  gap: 16px;
  flex-wrap: wrap;
}

.bracket-filters__label {
  font-size: 0.7rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: rgba(var(--v-theme-on-surface), 0.7);
  white-space: nowrap;
}

.bracket-filters__controls {
  display: flex;
  gap: 12px;
  flex-wrap: wrap;
}

/* Bracket viewer typography overrides */
:deep(.brackets-viewer) {
  font-family: inherit;
}

/* Participant names */
:deep(.brackets-viewer .participant) {
  font-size: 0.95rem;
  font-weight: 600;
  color: rgba(var(--v-theme-on-surface), 0.92);
  letter-spacing: 0.01em;
}

/* Scores */
:deep(.brackets-viewer .score) {
  font-size: 1rem;
  font-weight: 800;
  color: rgb(var(--v-theme-on-surface));
}

/* Winner highlight */
:deep(.brackets-viewer .participant.win .name) {
  color: rgb(var(--v-theme-success));
  font-weight: 700;
}

/* Round labels */
:deep(.brackets-viewer .round-name),
:deep(.brackets-viewer .round-label) {
  font-size: 0.7rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: rgba(var(--v-theme-on-surface), 0.5);
}

/* Match containers */
:deep(.brackets-viewer .match) {
  border-radius: 6px;
}

/* Embed mode */
.embed-root {
  position: relative;
  width: 100%;
  min-height: 200px;
  background: #fff;
  overflow: auto;
}

.embed-placeholder {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 40px;
  color: #999;
  font-size: 0.9rem;
}

.embed-watermark {
  position: fixed;
  bottom: 10px;
  right: 12px;
  font-size: 0.65rem;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: rgba(0, 0, 0, 0.35);
  text-decoration: none;
  pointer-events: all;
  z-index: 9999;
  background: rgba(255, 255, 255, 0.7);
  padding: 2px 6px;
  border-radius: 4px;
}

.embed-watermark:hover {
  color: rgba(0, 0, 0, 0.6);
}
</style>
