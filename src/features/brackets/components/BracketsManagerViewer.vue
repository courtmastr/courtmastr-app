<script setup lang="ts">
// Read-only bracket view over the API (GET .../bracket), refreshed by matchUpdated events on the tournament channel.
import { ref, computed, onMounted, onUnmounted, watch, nextTick } from 'vue';
import { useBracketStore } from '@/stores/brackets';
import { useTournamentStore } from '@/stores/tournaments';
import { useParticipantResolver } from '@/composables/useParticipantResolver';
import { getRealtimeClient, tournamentChannel } from '@/services/realtime';
import { isRoundRobinStage } from '@/features/brackets/utils/stageLayout';
import { prepareViewerData, type ViewerData } from '@/features/brackets/utils/prepareViewerData';
import { pickStage, toViewerData, type ApiBracket } from '@/features/brackets/utils/bracketData';
import { decorateBracket, decorateGameScores } from '@/features/brackets/utils/decorateBracket';
import { bracketGameScores, type BracketGameScores } from '@/features/brackets/utils/gameScores';
import { resolveMatchScoringConfig } from '@courtmastr/domain';
import type { Stage } from 'brackets-model';

import 'brackets-viewer/dist/brackets-viewer.min.css';
import { logger } from '@/utils/logger';

interface BracketsViewerGlobal {
  render: (data: unknown, config: Record<string, unknown>) => void;
}

let bracketsViewerLoaded = false;

async function loadBracketsViewer(): Promise<void> {
  if (bracketsViewerLoaded) return;
  await import('brackets-viewer/dist/brackets-viewer.min.js');
  bracketsViewerLoaded = true;
}

const props = defineProps<{
  tournamentId: string;
  categoryId: string;
  levelId?: string;
}>();

const bracketStore = useBracketStore();
const tournamentStore = useTournamentStore();
const { getParticipantName } = useParticipantResolver();

const loading = ref(true);
const error = ref<string | null>(null);
const bracketContainer = ref<HTMLElement | null>(null);
const lastUpdated = ref<Date | null>(null);

const lastUpdatedLabel = computed(() => {
  if (!lastUpdated.value) return null;
  const minutes = Math.floor((Date.now() - lastUpdated.value.getTime()) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes === 1) return '1m ago';
  return `${minutes}m ago`;
});

const viewerData = ref<ViewerData | null>(null);
/** Game scores of the shown stage's finished matches, by brackets-viewer match id (QA-20). */
const gameScores = ref<Map<number, BracketGameScores>>(new Map());
const stages = computed<Stage[]>(() => viewerData.value?.stages ?? []);
const containerId = `bracket-${Math.random().toString(36).slice(2)}`;
const isRoundRobinStageLayout = computed(() => isRoundRobinStage(stages.value));

let unsubscribeChannel: (() => void) | null = null;
let fetchTimeout: ReturnType<typeof setTimeout> | null = null;

const debouncedFetchBracketData = (): void => {
  if (fetchTimeout) clearTimeout(fetchTimeout);
  fetchTimeout = setTimeout(() => void fetchBracketData(), 300);
};

/** The stage the category currently shows (its stageId); a level's bracket has one stage. */
const preferredStageId = (): number | null | undefined =>
  props.levelId ? undefined : tournamentStore.categories.find((c) => c.id === props.categoryId)?.stageId;

/** Names: the server's participant names on the bracket's matches first, then the registration resolver. */
const nameResolver = (bracket: ApiBracket): ((registrationId: string) => string) => {
  const names = new Map<string, string>();
  for (const m of bracket.matches) {
    if (m.participant1Id && m.participant1Name) names.set(m.participant1Id, m.participant1Name);
    if (m.participant2Id && m.participant2Name) names.set(m.participant2Id, m.participant2Name);
  }
  return (registrationId) => names.get(registrationId) ?? getParticipantName(registrationId);
};

async function fetchBracketData(): Promise<void> {
  try {
    error.value = null;
    const bracket = await bracketStore.fetchBracket(props.tournamentId, props.categoryId, props.levelId);
    const stage = bracket ? pickStage(bracket, preferredStageId()) : undefined;
    if (!bracket || !stage) {
      viewerData.value = null;
      return;
    }
    viewerData.value = toViewerData(bracket, String(stage.id), nameResolver(bracket));
    gameScores.value = new Map(
      bracket.matches
        .filter((m) => String(m.stageId ?? '') === String(stage.id))
        .flatMap((m) => {
          const scores = bracketGameScores(m);
          return scores ? [[Number(m.bracketMatchId), scores] as const] : [];
        }),
    );
    lastUpdated.value = new Date();
    loading.value = false;
    await nextTick();
    renderBracket();
  } catch (err) {
    logger.error('Error fetching bracket data:', err);
    error.value = err instanceof Error && err.message ? err.message : 'Failed to load bracket';
  } finally {
    loading.value = false;
  }
}

function setupRealtimeListeners(): void {
  cleanupRealtimeListeners();
  unsubscribeChannel = getRealtimeClient().subscribe(tournamentChannel(props.tournamentId), {
    onEvents: (events) => {
      const touched = events.some(
        (e) => e.type === 'matchUpdated' && e.match.categoryId === props.categoryId && (!props.levelId || e.match.levelId === props.levelId),
      );
      if (touched) debouncedFetchBracketData();
    },
    onResync: debouncedFetchBracketData,
    onError: (code, detail) => logger.warn('Realtime bracket channel refused', { code, detail }),
  });
}

function cleanupRealtimeListeners(): void {
  unsubscribeChannel?.();
  unsubscribeChannel = null;
  if (fetchTimeout) {
    clearTimeout(fetchTimeout);
    fetchTimeout = null;
  }
}

function renderBracket(): void {
  if (!bracketContainer.value || !viewerData.value || stages.value.length === 0) return;

  try {
    const viewer = (window as unknown as { bracketsViewer?: BracketsViewerGlobal }).bracketsViewer;
    if (!viewer || !viewer.render) {
      throw new Error('Brackets viewer library not loaded');
    }

    bracketContainer.value.innerHTML = '';

    // LOCKED CONTRACT: brackets-viewer derives visual columns from first-seen round order, so the matches are
    // sorted by round first (prepareViewerData). Deep clone to remove Vue proxies.
    const data = JSON.parse(JSON.stringify(prepareViewerData(viewerData.value)));

    viewer.render(data, {
      selector: '#' + containerId,
      participantOriginPlacement: 'before',
      separatedChildCountLabel: true,
      showSlotsOrigin: true,
      showLowerBracketSlotsOrigin: true,
      highlightParticipantOnHover: true,
    });
    const category = tournamentStore.categories.find((c) => c.id === props.categoryId);
    decorateBracket(bracketContainer.value, resolveMatchScoringConfig(tournamentStore.currentTournament?.settings, category, String(stages.value[0]?.id ?? '')).gamesPerMatch);
    decorateGameScores(bracketContainer.value, gameScores.value);
  } catch (err) {
    logger.error('Error rendering bracket:', err);
    error.value = err instanceof Error && err.message ? err.message : 'Failed to render bracket';
  }
}

onMounted(async () => {
  await loadBracketsViewer();
  await fetchBracketData();
  setupRealtimeListeners();
});

watch(() => `${props.categoryId}:${props.levelId || ''}`, async () => {
  cleanupRealtimeListeners();
  loading.value = true;
  await fetchBracketData();
  setupRealtimeListeners();
});

onUnmounted(() => {
  cleanupRealtimeListeners();
});
</script>

<template>
  <div
    class="brackets-manager-viewer"
    :class="{ 'is-round-robin-stage': isRoundRobinStageLayout }"
  >
    <div
      v-if="loading"
      class="loading"
    >
      <v-progress-circular
        indeterminate
        color="primary"
      />
      <span>Loading bracket...</span>
    </div>
     
    <div
      v-else-if="error"
      class="error"
    >
      <v-alert
        type="error"
        :text="error"
      />
    </div>
     
    <div
      v-else-if="stages.length === 0"
      class="no-bracket"
    >
      <v-alert
        type="info"
        text="No bracket generated yet for this category"
      />
    </div>
     
    <div v-else>
      <!-- Add live indicator as per feedback -->
      <div class="bracket-header d-flex align-center mb-2">
        <h3 class="text-h6 font-weight-bold">
          Bracket
        </h3>
        <v-chip
          size="small"
          color="success"
          variant="elevated"
          class="ml-2"
        >
          <v-icon
            start
            size="x-small"
          >
            mdi-sync
          </v-icon>
          Live
        </v-chip>
        <span
          v-if="lastUpdatedLabel"
          class="text-caption text-medium-emphasis ml-3"
        >
          Updated {{ lastUpdatedLabel }}
        </span>
      </div>
      <div
        :id="containerId"
        ref="bracketContainer"
        class="bracket-container brackets-viewer"
      />
    </div>
  </div>
</template>

<style scoped>
.brackets-manager-viewer {
  width: 100%;
}

.bracket-header {
  padding: 8px 0;
}

.loading, .error, .no-bracket {
  padding: 2rem;
  text-align: center;
}

.bracket-container {
  width: 100%;
  overflow-x: auto;
}

.bracket-container :deep(.brackets-viewer) {
  min-width: 800px;
}

/* QA-20: the game scores of a finished match, under its two rows. Tokens follow the light and dark themes. */
.bracket-container :deep(.cm-game-scores) {
  display: flex;
  flex-wrap: wrap;
  gap: 0 var(--cm-space-1);
  padding: var(--cm-space-1) var(--cm-space-2) 0;
  font-size: var(--cm-text-meta);
  line-height: var(--cm-text-meta-lh);
  color: var(--cm-ink);
}

.bracket-container :deep(.cm-game-scores__label) {
  color: var(--cm-muted);
}

.bracket-container :deep(.cm-game-scores__value) {
  font-variant-numeric: tabular-nums;
  font-weight: 600;
}

.brackets-manager-viewer.is-round-robin-stage .bracket-container :deep(.brackets-viewer) {
  min-width: 0;
  width: 100%;
}

.brackets-manager-viewer.is-round-robin-stage .bracket-container :deep(.round-robin) {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  row-gap: 24px;
}

.brackets-manager-viewer.is-round-robin-stage .bracket-container :deep(.round-robin .group) {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(300px, 420px);
  column-gap: 24px;
  row-gap: 16px;
  align-items: start;
  margin-right: 0;
  width: 100%;
}

.brackets-manager-viewer.is-round-robin-stage .bracket-container :deep(.round-robin .group h2) {
  grid-column: 1 / -1;
  margin-bottom: 0;
}

.brackets-manager-viewer.is-round-robin-stage .bracket-container :deep(.round-robin .group .round) {
  grid-column: 1;
  margin: 0;
  width: 100%;
}

.brackets-manager-viewer.is-round-robin-stage .bracket-container :deep(.round-robin .group .round h3) {
  width: 100%;
}

.brackets-manager-viewer.is-round-robin-stage .bracket-container :deep(.round-robin .group table) {
  grid-column: 2;
  grid-row: 2;
  align-self: start;
  margin: 0;
  position: sticky;
  top: 12px;
  background: var(--primary-background);
  z-index: 1;
}

@media (max-width: 959px) {
  .brackets-manager-viewer.is-round-robin-stage .bracket-container {
    overflow-x: auto;
  }

  .brackets-manager-viewer.is-round-robin-stage .bracket-container :deep(.round-robin .group) {
    grid-template-columns: 1fr;
    row-gap: 12px;
  }

  .brackets-manager-viewer.is-round-robin-stage .bracket-container :deep(.round-robin .group table) {
    grid-column: 1;
    grid-row: auto;
    position: static;
    width: max-content;
    min-width: 100%;
  }
}
</style>
