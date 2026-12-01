<script setup lang="ts">
// The two "what this changes" states of a correction or reset (spec 04, 4b): confirm the started matches, or choose
// what happens to a draw that used these results. Shared by the correction dialog and any reset dialog.
import { computed } from 'vue';
import { STATUS_LABELS, type CorrectionChoice, type CorrectionOutcome } from '@/features/scoring/correctionOutcome';

type ImpactOutcome = Extract<CorrectionOutcome, { kind: 'confirm' } | { kind: 'choose' }>;

interface Props {
  outcome: ImpactOutcome;
  /** The confirmed list was refused because more matches started. */
  listChanged?: boolean;
  modelValue?: CorrectionChoice | null;
}

const props = withDefaults(defineProps<Props>(), { listChanged: false, modelValue: null });
const emit = defineEmits<{ 'update:modelValue': [value: CorrectionChoice | null] }>();

const choice = computed({
  get: () => props.modelValue,
  set: (value: CorrectionChoice | null) => emit('update:modelValue', value),
});

const drawName = computed(() => {
  if (props.outcome.kind !== 'choose' || props.outcome.draws.length === 0) return 'later draw';
  return props.outcome.draws.map((d) => d.name).join(' and ');
});
</script>

<template>
  <div
    v-if="outcome.kind === 'confirm'"
    data-testid="impact-confirm"
  >
    <div class="text-h6 font-weight-bold mb-2">
      This changes matches that have started
    </div>
    <v-alert
      v-if="listChanged"
      type="warning"
      variant="tonal"
      density="compact"
      class="mb-3"
      data-testid="impact-list-changed"
    >
      The list changed. Check these matches again.
    </v-alert>
    <p class="text-body-2 mb-3">
      Saving resets these matches. Their scores are cleared and their courts are freed.
    </p>
    <v-list
      density="compact"
      class="rounded-lg border"
    >
      <v-list-item
        v-for="row in outcome.affected"
        :key="row.matchId"
        :title="row.label"
        data-testid="impact-row"
      >
        <template #subtitle>
          <span v-if="row.courtName">{{ row.courtName }}</span>
          <span v-if="row.courtName && row.score"> · </span>
          <span v-if="row.score">{{ row.score }}</span>
        </template>
        <template #append>
          <v-chip
            size="small"
            variant="tonal"
          >
            {{ STATUS_LABELS[row.status] }}
          </v-chip>
        </template>
      </v-list-item>
    </v-list>
  </div>

  <div
    v-else
    data-testid="impact-choose"
  >
    <div class="text-h6 font-weight-bold mb-2">
      These results were used to make the {{ drawName }}
    </div>
    <v-radio-group
      v-model="choice"
      hide-details
    >
      <v-radio
        value="reopen_and_redraw"
        :disabled="!!outcome.redrawBlocked"
        data-testid="choice-reopen"
      >
        <template #label>
          <div>
            <div class="font-weight-bold">
              Reopen and redraw
            </div>
            <div class="text-body-2">
              Deletes the {{ drawName }} so you can generate it again. Only possible before any of its matches is called.
            </div>
            <div
              v-if="outcome.redrawBlocked"
              class="text-caption text-error"
              data-testid="redraw-blocked"
            >
              {{ outcome.redrawBlocked }}
            </div>
          </div>
        </template>
      </v-radio>
      <v-radio
        value="record_and_keep_draw"
        class="mt-2"
        data-testid="choice-keep"
      >
        <template #label>
          <div>
            <div class="font-weight-bold">
              Record and keep the draw
            </div>
            <div class="text-body-2">
              Saves the corrected result. The {{ drawName }} stays as drawn.
            </div>
          </div>
        </template>
      </v-radio>
    </v-radio-group>
  </div>
</template>
