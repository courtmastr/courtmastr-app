<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useDisplay } from 'vuetify';
import BaseDialog from '@/components/common/BaseDialog.vue';
import type { TournamentLifecycleState } from '@/types';
import {
  getStateChangeCopy,
  hasOutstandingMatches,
  type OutstandingMatchCounts,
} from './stateChangeCopy';

const props = withDefaults(defineProps<{
  modelValue: boolean;
  fromState: TournamentLifecycleState;
  toState: TournamentLifecycleState;
  loading?: boolean;
  /** Unfinished match counts, read for LIVE -> COMPLETED. */
  counts?: OutstandingMatchCounts | null;
  countsLoading?: boolean;
  countsError?: boolean;
}>(), {
  loading: false,
  counts: null,
  countsLoading: false,
  countsError: false,
});

const emit = defineEmits<{
  'update:modelValue': [value: boolean];
  confirm: [];
}>();

const { xs } = useDisplay();
const acknowledged = ref(false);

const copy = computed(() => getStateChangeCopy(props.fromState, props.toState, props.counts));
const showOutstanding = computed(() => props.toState === 'COMPLETED' && copy.value.requiresAcknowledgement);
const confirmDisabled = computed(() => copy.value.requiresAcknowledgement && !acknowledged.value);

watch(() => props.modelValue, (open) => {
  if (open) acknowledged.value = false;
}, { immediate: true });

const close = (): void => {
  emit('update:modelValue', false);
};

const confirm = (): void => {
  if (confirmDisabled.value || props.loading) return;
  emit('confirm');
};
</script>

<template>
  <BaseDialog
    :model-value="modelValue"
    :title="copy.title"
    :max-width="xs ? undefined : 480"
    :show-close="false"
    class="state-change-dialog"
    @update:model-value="(value: boolean) => emit('update:modelValue', value)"
  >
    <p class="text-body-2 mb-0">
      {{ copy.body }}
    </p>

    <template v-if="showOutstanding">
      <v-progress-linear
        v-if="countsLoading"
        indeterminate
        color="warning"
        class="mt-4"
        aria-label="Checking for unfinished matches"
      />
      <v-alert
        v-else-if="countsError || !counts"
        type="warning"
        variant="tonal"
        density="compact"
        class="mt-4"
      >
        Could not check for unfinished matches.
      </v-alert>
      <v-alert
        v-else-if="hasOutstandingMatches(counts)"
        type="warning"
        variant="tonal"
        density="compact"
        class="mt-4"
      >
        <ul class="state-change-dialog__counts">
          <li v-if="counts.onCourt > 0">
            {{ counts.onCourt }} {{ counts.onCourt === 1 ? 'match' : 'matches' }} on court now
          </li>
          <li v-if="counts.notPlayed > 0">
            {{ counts.notPlayed }} {{ counts.notPlayed === 1 ? 'match' : 'matches' }} not played
          </li>
        </ul>
      </v-alert>
      <v-checkbox
        v-model="acknowledged"
        label="I understand unfinished matches will have no result"
        density="comfortable"
        hide-details
        class="mt-2"
        data-testid="state-change-ack"
      />
    </template>

    <template #actions>
      <div class="state-change-dialog__actions">
        <v-btn
          variant="text"
          min-height="44"
          autofocus
          data-testid="state-change-cancel"
          @click="close"
        >
          Cancel
        </v-btn>
        <v-btn
          :color="copy.confirmColor"
          variant="flat"
          min-height="44"
          :loading="loading"
          :disabled="confirmDisabled"
          data-testid="state-change-confirm"
          @click="confirm"
        >
          {{ copy.confirmLabel }}
        </v-btn>
      </div>
    </template>
  </BaseDialog>
</template>

<style scoped>
.state-change-dialog__counts {
  margin: 0;
  padding-left: 20px;
}

.state-change-dialog__actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  width: 100%;
  padding: 0 8px 8px;
}

@media (max-width: 599px) {
  .state-change-dialog__actions {
    flex-direction: column-reverse;
  }

  .state-change-dialog__actions .v-btn {
    width: 100%;
  }
}
</style>
