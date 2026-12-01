<script setup lang="ts">
// Picks the match to call to a court (Call next) or to put on deck in place of the called one (Replace).
// Lists only waiting matches with no blocker; blocked matches are called from the queue, where the reason shows.
import { computed } from 'vue';
import type { WaitingEntry } from '@/features/tournaments/composables/useCourtBoard';

const props = defineProps<{
  modelValue: boolean;
  courtName: string;
  mode: 'call' | 'replace';
  waiting: WaitingEntry[];
  getParticipantName: (id: string | undefined) => string;
  getCategoryName: (id: string) => string;
  /** The match on deck now (Replace): not offered again. */
  excludeMatchId?: string | null;
}>();

const emit = defineEmits<{
  'update:modelValue': [value: boolean];
  pick: [matchId: string];
}>();

const choices = computed(() => props.waiting.filter((w) => w.blockers.length === 0 && w.match.id !== props.excludeMatchId));
const title = computed(() => (props.mode === 'replace' ? `Replace the call to ${props.courtName}` : `Call next to ${props.courtName}`));

const pick = (matchId: string): void => {
  emit('pick', matchId);
  emit('update:modelValue', false);
};
</script>

<template>
  <v-dialog
    :model-value="modelValue"
    max-width="480"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <v-card data-testid="call-match-dialog">
      <v-card-title class="text-subtitle-1 font-weight-bold">
        {{ title }}
      </v-card-title>
      <v-list
        v-if="choices.length > 0"
        density="compact"
        class="py-0"
      >
        <v-list-item
          v-for="entry in choices"
          :key="entry.match.id"
          :data-testid="`call-pick-${entry.match.id}`"
          @click="pick(entry.match.id)"
        >
          <v-list-item-title class="text-body-2 font-weight-medium">
            {{ getParticipantName(entry.match.participant1Id) }} vs {{ getParticipantName(entry.match.participant2Id) }}
          </v-list-item-title>
          <v-list-item-subtitle class="text-caption">
            {{ getCategoryName(entry.match.categoryId) }}
          </v-list-item-subtitle>
        </v-list-item>
      </v-list>
      <v-card-text
        v-else
        class="text-body-2 text-medium-emphasis"
      >
        No waiting match is free to call. Blocked matches show why in the queue.
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn
          variant="text"
          @click="emit('update:modelValue', false)"
        >
          Cancel
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>
