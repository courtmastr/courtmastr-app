<script setup lang="ts">
import { computed } from 'vue';
import { useDisplay } from 'vuetify';
import type { Court, Match } from '@/types';
import CourtCard from './CourtCard.vue';

interface Props {
  courts: Court[];
  matches: Match[];
  matchDurations?: Map<string, number>; // matchId -> duration in minutes
  getCategoryName: (id: string) => string;
  readOnly?: boolean; // Pass-through to CourtCard: hides action buttons
  /** Below 600px free courts become one compact row each inside a single card (default true). */
  compactFreeOnPhone?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
  compactFreeOnPhone: true,
});

const { xs } = useDisplay();

const emit = defineEmits<{
  assign: [courtId: string];
  score: [match: Match];
  release: [courtId: string];
}>();

// Get match assigned to a court
function getMatchForCourt(courtId: string): Match | undefined {
  return props.matches.find(m => 
    m.courtId === courtId && 
    (m.status === 'in_progress' || m.status === 'ready' || m.status === 'scheduled')
  );
}

// Sort courts by number ascending
const sortedCourts = computed(() => {
  return [...props.courts].sort((a, b) => (a.number || 0) - (b.number || 0));
});

// Filter out maintenance courts for display (optional - can be toggled)
const displayCourts = computed(() => sortedCourts.value);

function isFreeCourt(court: Court): boolean {
  return (court.status === 'available' || !court.status) && !getMatchForCourt(court.id);
}

const compactPhoneLayout = computed(() => xs.value && props.compactFreeOnPhone && !props.readOnly);

/** On a phone only courts with a match (or blocked) use the full card. */
const cardCourts = computed(() =>
  compactPhoneLayout.value ? displayCourts.value.filter((court) => !isFreeCourt(court)) : displayCourts.value
);
const freeCourtRows = computed(() =>
  compactPhoneLayout.value ? displayCourts.value.filter(isFreeCourt) : []
);

const gridColumns = computed(() => {
  const count = displayCourts.value.length;
  if (count <= 2) return 1;
  if (count <= 4) return 2;
  if (count <= 9) return 3;
  return 4;
});
</script>

<template>
  <div class="court-grid">
    <div 
      class="court-grid__container"
      :style="{ gridTemplateColumns: `repeat(${gridColumns}, 1fr)` }"
    >
      <court-card
        v-for="court in cardCourts"
        :key="court.id"
        :court="court"
        :match="getMatchForCourt(court.id)"
        :category-name="getCategoryName(getMatchForCourt(court.id)?.categoryId || '')"
        :match-duration="matchDurations?.get(getMatchForCourt(court.id)?.id || '')"
        :read-only="readOnly"
        @assign="emit('assign', $event)"
        @score="emit('score', $event)"
        @release="emit('release', $event)"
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

/* Responsive adjustments */
@media (max-width: 960px) {
  .court-grid__container {
    grid-template-columns: repeat(2, 1fr) !important;
  }
}

@media (max-width: 600px) {
  .court-grid__container {
    grid-template-columns: 1fr !important;
  }
}
</style>
