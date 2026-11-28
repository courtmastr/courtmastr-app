<script setup lang="ts">
import { computed } from 'vue';
import type { Leaderboard } from '@/types/leaderboard';

const props = withDefaults(defineProps<{
  leaderboard: Leaderboard;
  /** "Current Leader" is shown only for a single event; a combined list across events has no leader. */
  showLeader?: boolean;
}>(), {
  showLeader: true,
});

const figures = computed(() => [
  { key: 'participants', label: 'Participants', value: props.leaderboard.totalParticipants },
  { key: 'played', label: 'Matches Played', value: props.leaderboard.completedMatches },
  { key: 'active', label: 'Still Active', value: props.leaderboard.activeParticipants },
]);

const leaderName = computed(() => props.leaderboard.entries[0]?.participantName ?? '—');
</script>

<template>
  <div class="leaderboard-summary mb-4">
    <!-- One neutral row of compact figures (fits a 390px phone) -->
    <v-card
      variant="outlined"
      class="leaderboard-summary__figures"
    >
      <div
        v-for="figure in figures"
        :key="figure.key"
        class="leaderboard-summary__figure"
      >
        <div class="text-h6 font-weight-bold">
          {{ figure.value }}
        </div>
        <div class="leaderboard-summary__label">
          {{ figure.label }}
        </div>
      </div>
    </v-card>

    <v-card
      v-if="showLeader"
      variant="outlined"
      class="leaderboard-summary__leader"
    >
      <v-icon
        icon="mdi-trophy"
        size="20"
        color="warning"
        class="mr-2"
      />
      <div class="min-w-0">
        <div class="leaderboard-summary__label">
          Current Leader
        </div>
        <div
          class="text-body-1 font-weight-bold leaderboard-summary__leader-name"
          :title="leaderName"
        >
          {{ leaderName }}
        </div>
      </div>
    </v-card>
  </div>
</template>

<style scoped>
.leaderboard-summary {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
}

.leaderboard-summary__figures {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  flex: 2 1 320px;
}

.leaderboard-summary__figure {
  padding: 10px 8px;
  text-align: center;
}

.leaderboard-summary__label {
  font-size: 12px;
  color: #475569;
}

.leaderboard-summary__leader {
  display: flex;
  align-items: center;
  padding: 10px 14px;
  flex: 1 1 220px;
  min-width: 0;
}

.leaderboard-summary__leader-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.min-w-0 {
  min-width: 0;
}
</style>
