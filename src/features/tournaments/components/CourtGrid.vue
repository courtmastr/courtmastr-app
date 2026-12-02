<script setup lang="ts">
import { computed } from 'vue';
import { useDisplay } from 'vuetify';
import type { Court, Match } from '@/types';
import type { CourtBoardEntry } from '@/features/tournaments/composables/useCourtBoard';
import CourtCard from './CourtCard.vue';

interface Props {
  courts: Court[];
  matches: Match[];
  matchDurations?: Map<string, number>; // matchId -> duration in minutes
  getCategoryName: (id: string) => string;
  readOnly?: boolean; // Pass-through to CourtCard: hides action buttons
  /** Below 600px free courts become one compact row each inside a single card (default true). */
  compactFreeOnPhone?: boolean;
  /** The server's court board (slice 2). When given it decides each court's current and on-deck match. */
  board?: CourtBoardEntry[] | null;
  /** True while a command for this match runs (the court's buttons wait). */
  isBusy?: (matchId: string) => boolean;
  /** Pass-through to CourtCard: staff may type the final score of a match in play. */
  canEnterFinalScore?: boolean;
  /** Why no waiting match can be called; passed to every card so Call next and the queue agree. */
  callBlockedReason?: string;
}

const props = withDefaults(defineProps<Props>(), {
  compactFreeOnPhone: true,
  board: null,
  isBusy: () => false,
});

const { xs } = useDisplay();

const emit = defineEmits<{
  assign: [courtId: string];
  score: [match: Match];
  'enter-final-score': [match: Match];
  release: [courtId: string];
  call: [courtId: string];
  'undo-call': [courtId: string, match: Match];
  'replace-call': [courtId: string, match: Match];
  start: [courtId: string, match: Match];
}>();

const boardByCourt = computed(() => new Map((props.board ?? []).map((entry) => [entry.court.id, entry])));
const usesBoard = computed(() => Boolean(props.board));

// The match on a court: the board's when it has loaded, else derived from the match list.
function getMatchForCourt(courtId: string): Match | undefined {
  if (usesBoard.value) return boardByCourt.value.get(courtId)?.currentMatch ?? undefined;
  return props.matches.find(m =>
    m.courtId === courtId &&
    (m.status === 'in_progress' || m.status === 'ready' || m.status === 'scheduled')
  );
}

function getOnDeck(courtId: string): CourtBoardEntry | undefined {
  const entry = boardByCourt.value.get(courtId);
  return entry?.onDeckMatch ? entry : undefined;
}

function courtBusy(courtId: string): boolean {
  const entry = boardByCourt.value.get(courtId);
  return [entry?.currentMatch?.id, entry?.onDeckMatch?.id].some((id) => Boolean(id && props.isBusy(id)));
}

// Sort courts by number ascending (the board's court copy when loaded: it carries the on-deck fields)
const sortedCourts = computed(() => {
  const source = usesBoard.value ? (props.board ?? []).map((entry) => entry.court) : props.courts;
  return [...source].sort((a, b) => (a.number || 0) - (b.number || 0));
});

// Filter out maintenance courts for display (optional - can be toggled)
const displayCourts = computed(() => sortedCourts.value);

function isFreeCourt(court: Court): boolean {
  return (court.status === 'available' || !court.status) && !getMatchForCourt(court.id) && !getOnDeck(court.id);
}

const compactPhoneLayout = computed(() => xs.value && props.compactFreeOnPhone && !props.readOnly);

/** On a phone only courts with a match (or blocked) use the full card. */
const cardCourts = computed(() =>
  compactPhoneLayout.value ? displayCourts.value.filter((court) => !isFreeCourt(court)) : displayCourts.value
);
const freeCourtRows = computed(() =>
  compactPhoneLayout.value ? displayCourts.value.filter(isFreeCourt) : []
);
</script>

<template>
  <div class="court-grid">
    <div class="court-grid__container">
      <court-card
        v-for="court in cardCourts"
        :key="court.id"
        :court="court"
        :match="getMatchForCourt(court.id)"
        :on-deck-match="getOnDeck(court.id)?.onDeckMatch ?? null"
        :called-at="getOnDeck(court.id)?.calledAt ?? null"
        :call-enabled="usesBoard"
        :busy="courtBusy(court.id)"
        :call-blocked-reason="callBlockedReason"
        :can-enter-final-score="canEnterFinalScore"
        :category-name="getCategoryName(getMatchForCourt(court.id)?.categoryId || '')"
        :match-duration="matchDurations?.get(getMatchForCourt(court.id)?.id || '')"
        :read-only="readOnly"
        @assign="emit('assign', $event)"
        @score="emit('score', $event)"
        @enter-final-score="emit('enter-final-score', $event)"
        @release="emit('release', $event)"
        @call="emit('call', $event)"
        @undo-call="(courtId, match) => emit('undo-call', courtId, match)"
        @replace-call="(courtId, match) => emit('replace-call', courtId, match)"
        @start="(courtId, match) => emit('start', courtId, match)"
      />
    </div>

    <!-- Phone: content placed between busy courts and the free-court list (Match Control puts the Ready Queue here) -->
    <slot
      v-if="compactPhoneLayout"
      name="before-free"
    />

    <v-card
      v-if="freeCourtRows.length > 0"
      variant="outlined"
      class="court-grid__free mx-3 mb-3"
    >
      <template
        v-for="(court, index) in freeCourtRows"
        :key="court.id"
      >
        <div class="court-grid__free-row">
          <span class="text-body-2 font-weight-bold">{{ court.name }}</span>
          <span class="text-body-2 text-medium-emphasis ml-1">· Free</span>
          <v-spacer />
          <v-btn
            variant="outlined"
            color="success"
            min-height="44"
            prepend-icon="mdi-plus"
            @click="emit('assign', court.id)"
          >
            Assign
          </v-btn>
        </div>
        <v-divider v-if="index < freeCourtRows.length - 1" />
      </template>
    </v-card>
    
    <!-- Empty State -->
    <div
      v-if="displayCourts.length === 0"
      class="court-grid__empty text-center pa-8"
    >
      <v-icon
        size="48"
        color="grey-lighten-1"
        class="mb-4"
      >
        mdi-badminton
      </v-icon>
      <div class="text-h6 text-medium-emphasis mb-2">
        No Courts Configured
      </div>
      <div class="text-body-2 text-medium-emphasis">
        Add courts in tournament settings to start managing matches
      </div>
    </div>
  </div>
</template>

<style scoped>
.court-grid {
  height: 100%;
  overflow-y: auto;
}

.court-grid__container {
  display: grid;
  /* Spec 02 section 4.3: cards never shrink under 280 px (they shrank to 64 px at tablet width before). */
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
  gap: 12px;
  padding: 12px;
}

.court-grid__free-row {
  display: flex;
  align-items: center;
  min-height: 48px;
  padding: 2px 12px;
}

.court-grid__empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  height: 100%;
  opacity: 0.7;
}

@media (max-width: 600px) {
  .court-grid__container {
    grid-template-columns: 1fr;
  }
}
</style>
