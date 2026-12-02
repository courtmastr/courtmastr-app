<template>
  <v-dialog
    :model-value="modelValue"
    max-width="480"
    persistent
    @update:model-value="$emit('update:modelValue', $event)"
  >
    <v-card v-if="match">
      <v-card-title class="text-wrap">
        End match early
      </v-card-title>

      <v-card-text>
        <v-radio-group
          v-model="outcome"
          label="What happened?"
          :messages="outcomeHint"
          class="mb-2"
        >
          <v-radio
            value="walkover"
            label="Walkover: one side did not play"
            :disabled="playStarted"
          />
          <v-radio
            value="retired"
            label="Retired: one side stopped during the match"
            :disabled="!playStarted"
          />
        </v-radio-group>

        <v-radio-group
          v-model="selectedWinner"
          label="Who wins?"
          class="mb-2"
        >
          <v-radio
            :value="match.participant1Id"
            :label="name1"
          />
          <v-radio
            :value="match.participant2Id"
            :label="name2"
          />
        </v-radio-group>

        <v-alert
          v-if="summary"
          type="info"
          variant="tonal"
          density="compact"
          data-testid="end-early-summary"
        >
          {{ summary }}
        </v-alert>
      </v-card-text>

      <v-card-actions>
        <v-spacer />
        <v-btn
          variant="text"
          min-height="44"
          @click="$emit('update:modelValue', false)"
        >
          Cancel
        </v-btn>
        <v-btn
          color="warning"
          variant="flat"
          min-height="44"
          :loading="loading"
          :disabled="!selectedWinner || !outcome"
          @click="confirm"
        >
          {{ outcome === 'retired' ? 'Record retirement' : 'Record walkover' }}
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
// "End match early" (#281): a walkover before the first point, a retirement once play has started. A retirement
// keeps every finished game and the game in play ("21-18, 11-9 ret.").
import { computed, ref, watch } from 'vue';
import { useParticipantResolver } from '@/composables/useParticipantResolver';
import { formatScoreLine, hasPlayStarted, type EarlyEndOutcome } from '@courtmastr/domain';
import type { Match } from '@/types';

const props = defineProps<{
  modelValue: boolean;
  match: Match | null;
  loading?: boolean;
}>();

const emit = defineEmits<{
  'update:modelValue': [value: boolean];
  confirm: [winnerId: string, outcome: EarlyEndOutcome];
}>();

const { getParticipantName } = useParticipantResolver();

const selectedWinner = ref<string>('');
const outcome = ref<EarlyEndOutcome | null>(null);

// Names come from the match payload first (every role gets them), the roster only as a fallback.
const name1 = computed(() => props.match?.participant1Name || getParticipantName(props.match?.participant1Id));
const name2 = computed(() => props.match?.participant2Name || getParticipantName(props.match?.participant2Id));
const playStarted = computed(() => hasPlayStarted(props.match?.scores ?? []));
const outcomeHint = computed(() => (playStarted.value ? 'Play has started, so this is a retirement.' : 'No points scored yet, so this is a walkover.'));

const summary = computed((): string | null => {
  const match = props.match;
  if (!match || !selectedWinner.value || !outcome.value) return null;
  const winnerIsP1 = selectedWinner.value === match.participant1Id;
  const winner = winnerIsP1 ? name1.value : name2.value;
  const loser = winnerIsP1 ? name2.value : name1.value;
  if (outcome.value === 'walkover') return `${winner} wins by walkover. No score is recorded.`;
  return `${winner} wins. ${loser} retired at ${formatScoreLine(match.scores)}.`;
});

watch(() => props.modelValue, (open) => {
  if (open) {
    selectedWinner.value = '';
    outcome.value = playStarted.value ? 'retired' : 'walkover';
  }
}, { immediate: true });

function confirm(): void {
  if (selectedWinner.value && outcome.value) {
    emit('confirm', selectedWinner.value, outcome.value);
  }
}
</script>
