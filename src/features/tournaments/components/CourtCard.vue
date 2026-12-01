<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue';
import { useMatchDisplay } from '@/composables/useMatchDisplay';
import { useParticipantResolver } from '@/composables/useParticipantResolver';
import type { Court, Match } from '@/types';

interface Props {
  court: Court;
  match?: Match;
  /** The match called to this court as next up (slice 2 Call to Court). */
  onDeckMatch?: Match | null;
  /** When the on-deck match was called. */
  calledAt?: Date | null;
  categoryName?: string;
  matchDuration?: number; // in minutes
  readOnly?: boolean; // Hide action buttons (for public/display views)
  /** Show the Call to Court actions (Call next, Undo, Replace, Start). Off until the court board has loaded. */
  callEnabled?: boolean;
  /** A command for this court is running: its buttons wait. */
  busy?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
  onDeckMatch: null,
  calledAt: null,
  readOnly: false,
  callEnabled: false,
  busy: false,
});

const emit = defineEmits<{
  assign: [courtId: string];
  score: [match: Match];
  release: [courtId: string];
  call: [courtId: string];
  'undo-call': [courtId: string, match: Match];
  'replace-call': [courtId: string, match: Match];
  start: [courtId: string, match: Match];
}>();

const { formatMatchDuration } = useMatchDisplay();
const { getParticipantName } = useParticipantResolver();

type CourtBandState = 'closed' | 'live' | 'ready' | 'called' | 'free';

// One state per card (spec 02 section 4.2): a band down the left edge plus a text label; colour is never the only signal.
const BAND: Record<CourtBandState, { label: string; color: string }> = {
  closed: { label: 'CLOSED', color: 'warning' },
  live: { label: 'LIVE', color: 'success' },
  ready: { label: 'READY', color: 'info' },
  called: { label: 'CALLED', color: '#b45309' },
  free: { label: 'FREE', color: 'default' },
};

const bandState = computed<CourtBandState>(() => {
  if (props.court.status === 'maintenance') return 'closed';
  // Match presence is the source of truth: court.status can lag behind.
  if (props.match) return props.match.status === 'in_progress' ? 'live' : 'ready';
  if (props.onDeckMatch) return 'called';
  return 'free';
});

const visualState = computed(() => ({ ...BAND[bandState.value], borderClass: `court-card--${bandState.value}` }));

// Keep these as aliases for template use
const statusColor = computed(() => visualState.value.color);
const statusLabel = computed(() => visualState.value.label);

const hasMatch = computed(() => !!props.match);

const participant1Name = computed(() => props.match ? getParticipantName(props.match.participant1Id) : 'TBD');
const participant2Name = computed(() => props.match ? getParticipantName(props.match.participant2Id) : 'TBD');

// Current live score: latest game in scores array
const currentScore = computed(() => {
  const scores = props.match?.scores;
  if (!scores || scores.length === 0) return null;
  const game = scores[scores.length - 1];
  return {
    score1: game.score1,
    score2: game.score2,
    gameNumber: game.gameNumber,
    totalGames: scores.length,
    isComplete: game.isComplete,
  };
});

// Games won so far (finished games only), shown before the current points.
const gamesWon = computed(() => {
  const won = { p1: 0, p2: 0 };
  for (const game of props.match?.scores ?? []) {
    if (!game.isComplete) continue;
    if (game.score1 > game.score2) won.p1 += 1;
    else if (game.score2 > game.score1) won.p2 += 1;
  }
  return won;
});

const showLiveScore = computed(() => Boolean(currentScore.value) && props.match?.status === 'in_progress');

const onDeck1Name = computed(() => (props.onDeckMatch ? getParticipantName(props.onDeckMatch.participant1Id) : ''));
const onDeck2Name = computed(() => (props.onDeckMatch ? getParticipantName(props.onDeckMatch.participant2Id) : ''));

/** "Called mm:ss ago", ticking every second while a match is on deck. */
const now = ref(Date.now());
let ticker: ReturnType<typeof setInterval> | null = null;
const stopTicker = (): void => {
  if (ticker) clearInterval(ticker);
  ticker = null;
};
watch(
  () => props.calledAt,
  (calledAt) => {
    stopTicker();
    now.value = Date.now();
    if (calledAt) ticker = setInterval(() => (now.value = Date.now()), 1000);
  },
  { immediate: true },
);
onUnmounted(stopTicker);

const calledAgo = computed(() => {
  if (!props.calledAt) return '';
  const seconds = Math.max(0, Math.floor((now.value - props.calledAt.getTime()) / 1000));
  const mm = String(Math.floor(seconds / 60)).padStart(2, '0');
  const ss = String(seconds % 60).padStart(2, '0');
  return `Called ${mm}:${ss} ago`;
});

const courtOpen = computed(() => props.court.status !== 'maintenance');
/** Any open court with nothing on deck offers the picker (the server allows a call while the court plays). */
const showCallNext = computed(() => props.callEnabled && courtOpen.value && !props.onDeckMatch);
</script>

<template>
  <v-card
    :class="['court-card', visualState.borderClass]"
    :data-state="bandState"
    variant="outlined"
    density="compact"
  >
    <!-- Header: Court Name & Status badge -->
    <v-card-item class="pa-2 pb-1">
      <v-card-title
        class="text-subtitle-2 font-weight-bold px-0"
        style="font-size:13px!important;font-weight:800!important;"
      >
        {{ court.name }}
      </v-card-title>
      <template #append>
        <v-chip
          :color="statusColor"
          size="x-small"
          variant="tonal"
          label
          style="font-size:10px;font-weight:700;letter-spacing:0.5px;"
        >
          {{ statusLabel }}
        </v-chip>
      </template>
    </v-card-item>

    <!-- Match Info -->
    <v-card-text class="pa-2 pt-0">
      <div
        v-if="hasMatch"
        class="match-info"
      >
        <!-- Elapsed time -->
        <div class="d-flex align-center mb-2">
          <span
            v-if="matchDuration && matchDuration > 0 && match?.status === 'in_progress'"
            class="text-caption font-weight-medium"
            :class="matchDuration > 50 ? 'text-warning' : 'text-medium-emphasis'"
          >
            <v-icon
              size="10"
              class="mr-1"
            >mdi-timer-outline</v-icon>{{ formatMatchDuration(matchDuration) }}
          </span>
        </div>

        <!-- Players + Live Score: games won ("G") before the current points ("Pts") -->
        <div class="players text-body-2">
          <div
            v-if="showLiveScore"
            class="score-row score-row--header text-caption text-medium-emphasis"
          >
            <span class="flex-grow-1" />
            <span class="score-games">G</span>
            <span class="score-points">Pts</span>
          </div>
          <div class="score-row">
            <div class="player-name font-weight-medium flex-grow-1">
              {{ participant1Name }}
            </div>
            <template v-if="showLiveScore">
              <span class="score-games">{{ gamesWon.p1 }}</span>
              <span class="score-display score-points">{{ currentScore?.score1 }}</span>
            </template>
          </div>
          <div class="vs text-caption text-medium-emphasis">
            vs
          </div>
          <div class="score-row">
            <div class="player-name font-weight-medium flex-grow-1">
              {{ participant2Name }}
            </div>
            <template v-if="showLiveScore">
              <span class="score-games">{{ gamesWon.p2 }}</span>
              <span class="score-display score-points">{{ currentScore?.score2 }}</span>
            </template>
          </div>
        </div>

        <!-- Category -->
        <div
          v-if="categoryName"
          class="text-caption text-medium-emphasis mt-2 text-truncate"
        >
          {{ categoryName }}
        </div>

        <!-- On deck: the next match called to this court -->
        <div
          v-if="onDeckMatch"
          class="on-deck mt-2 pt-2"
          data-testid="court-on-deck"
        >
          <div class="text-caption font-weight-bold">
            On deck
          </div>
          <div class="text-body-2 on-deck__names">
            {{ onDeck1Name }} vs {{ onDeck2Name }}
          </div>
          <div
            v-if="calledAt"
            class="text-caption text-medium-emphasis called-ago"
          >
            {{ calledAgo }}
          </div>
          <div
            v-if="!readOnly && callEnabled"
            class="d-flex gap-2 mt-1"
          >
            <v-btn
              size="small"
              variant="text"
              :disabled="busy"
              data-testid="court-undo-call"
              @click="emit('undo-call', court.id, onDeckMatch)"
            >
              Undo
            </v-btn>
            <v-btn
              size="small"
              variant="text"
              color="primary"
              :disabled="busy"
              data-testid="court-replace-call"
              @click="emit('replace-call', court.id, onDeckMatch)"
            >
              Replace
            </v-btn>
          </div>
        </div>
      </div>

      <!-- Called: nothing on the court yet, the next match is called to it -->
      <div
        v-else-if="onDeckMatch"
        class="match-info"
        data-testid="court-called"
      >
        <div class="text-caption font-weight-bold text-medium-emphasis mb-1">
          Called to court
        </div>
        <div class="player-name">
          {{ onDeck1Name }}
        </div>
        <div class="vs text-caption text-medium-emphasis">
          vs
        </div>
        <div class="player-name">
          {{ onDeck2Name }}
        </div>
        <div
          v-if="calledAt"
          class="text-caption text-medium-emphasis mt-1 called-ago"
        >
          {{ calledAgo }}
        </div>
      </div>

      <!-- Empty State -->
      <div
        v-else
        class="empty-state text-center py-4"
      >
        <v-icon
          size="32"
          color="grey-lighten-1"
          class="mb-2"
        >
          mdi-badminton
        </v-icon>
        <div class="text-caption text-medium-emphasis">
          No match assigned
        </div>
      </div>
    </v-card-text>

    <!-- Actions (hidden in read-only / public display mode) -->
    <v-card-actions
      v-if="!readOnly"
      class="pa-2 pt-0"
    >
      <template v-if="hasMatch">
        <div class="d-flex w-100 gap-2 flex-wrap">
          <v-btn
            v-if="match?.status === 'in_progress' || match?.status === 'ready' || match?.status === 'scheduled'"
            variant="flat"
            color="primary"
            size="small"
            class="flex-grow-1"
            prepend-icon="mdi-scoreboard"
            @click="emit('score', match!)"
          >
            Score
          </v-btn>
          <v-btn
            variant="text"
            color="error"
            size="small"
            prepend-icon="mdi-link-off"
            aria-label="Release court"
            @click="emit('release', court.id)"
          >
            Release
          </v-btn>
          <v-btn
            v-if="showCallNext"
            variant="tonal"
            color="primary"
            size="small"
            prepend-icon="mdi-bullhorn-outline"
            :disabled="busy"
            data-testid="court-call-next"
            @click="emit('call', court.id)"
          >
            Call next
          </v-btn>
        </div>
      </template>
      <!-- Called on a free court: the called match is the only action (no picker) -->
      <template v-else-if="onDeckMatch && callEnabled">
        <div class="d-flex w-100 gap-2 flex-wrap">
          <v-btn
            variant="flat"
            color="primary"
            size="small"
            class="flex-grow-1"
            prepend-icon="mdi-play"
            :disabled="busy || !courtOpen"
            data-testid="court-start-called"
            @click="emit('start', court.id, onDeckMatch)"
          >
            Start
          </v-btn>
          <v-btn
            size="small"
            variant="text"
            :disabled="busy"
            data-testid="court-undo-call"
            @click="emit('undo-call', court.id, onDeckMatch)"
          >
            Undo
          </v-btn>
          <v-btn
            size="small"
            variant="text"
            color="primary"
            :disabled="busy"
            data-testid="court-replace-call"
            @click="emit('replace-call', court.id, onDeckMatch)"
          >
            Replace
          </v-btn>
        </div>
      </template>
      <div
        v-else-if="court.status === 'available' || !court.status"
        class="d-flex flex-column w-100"
      >
        <v-btn
          variant="outlined"
          color="success"
          size="small"
          block
          prepend-icon="mdi-plus"
          @click="emit('assign', court.id)"
        >
          Assign
        </v-btn>
        <v-btn
          v-if="showCallNext"
          variant="tonal"
          color="primary"
          size="small"
          block
          class="ml-0 mt-1"
          prepend-icon="mdi-bullhorn-outline"
          :disabled="busy"
          data-testid="court-call-next"
          @click="emit('call', court.id)"
        >
          Call next
        </v-btn>
      </div>
      <template v-else-if="court.status === 'in_use' && !hasMatch">
        <v-btn
          variant="text"
          color="error"
          size="small"
          block
          aria-label="Release court"
          @click="emit('release', court.id)"
        >
          Release
        </v-btn>
      </template>
    </v-card-actions>
  </v-card>
</template>

<style scoped>
.court-card {
  height: 100%;
  display: flex;
  flex-direction: column;
  transition: border-color 0.15s ease, background 0.15s ease;
}

/* Spec 02 section 4.2: a 6 px status band down the left edge, always with the text label in the header. */
.court-card {
  min-width: 280px;
  min-height: 160px;
  border-left-width: 6px !important;
  border-left-style: solid !important;
  background: rgb(var(--v-theme-surface)) !important;
}

.court-card--live {
  border-left-color: rgb(var(--v-theme-success)) !important;
}

.court-card--ready {
  border-left-color: rgb(var(--v-theme-info)) !important;
}

.court-card--called {
  border-left-color: #b45309 !important; /* amber 700: 5.0:1 on white */
}

.court-card--free {
  border-left-color: #94a3b8 !important;
  background: #fafafa !important;
}

.court-card--closed {
  border-left-color: rgb(var(--v-theme-warning)) !important;
  background: #fff7ed !important;
}

.on-deck {
  border-top: 1px dashed #cbd5e1;
}

.on-deck__names {
  overflow-wrap: anywhere;
}

.called-ago {
  font-variant-numeric: tabular-nums;
}

.match-info {
  min-height: 80px;
}

.players {
  line-height: 1.4;
}

.player-name {
  min-width: 0;
  font-weight: 600;
  /* Doubles names wrap to two lines per side; never cut mid-pair. */
  white-space: normal;
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.score-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.score-row--header {
  font-size: 11px;
  line-height: 1;
}

.score-games {
  min-width: 16px;
  text-align: right;
  flex-shrink: 0;
  font-size: 12px;
  color: #475569;
  font-variant-numeric: tabular-nums;
}

.score-points {
  min-width: 24px;
  text-align: right;
  flex-shrink: 0;
}

.vs {
  text-align: center;
  font-size: 11px;
  color: #64748b;
  padding: 1px 0;
}

.empty-state {
  opacity: 0.6;
}

.gap-2 {
  gap: 8px;
}

.score-display {
  min-width: 24px;
  text-align: right;
  color: #15803d;
  line-height: 1.2;
  font-size: 17px !important;
  font-weight: 800 !important;
  font-variant-numeric: tabular-nums;
}
</style>
