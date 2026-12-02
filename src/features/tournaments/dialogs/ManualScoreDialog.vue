<script setup lang="ts">
// Final score entry (#279): every filled game must be a real badminton score (rule R2 in @courtmastr/domain, the
// same rule the API applies), shown under the row on blur or when Save is pressed; Save is disabled while an error
// shows. Opening it on a match in play shows no error for the game still in progress (redesign PR 5b).
import { ref, computed, watch } from 'vue';
import { useDisplay } from 'vuetify';
import { useNotificationStore } from '@/stores/notifications';
import { useScoringStore } from '@/stores/scoring';
import { useMatchDisplay } from '@/composables/useMatchDisplay';
import { useParticipantResolver } from '@/composables/useParticipantResolver';
import BaseDialog from '@/components/common/BaseDialog.vue';
import WalkoverDialog from '@/features/tournaments/components/WalkoverDialog.vue';
import {
  resolveMatchScoringConfig,
  validateMatchEntry,
  type EarlyEndOutcome,
} from '@courtmastr/domain';
import type { Match, Tournament, Category, ScoringConfig } from '@/types';

const props = withDefaults(defineProps<{
  modelValue: boolean;
  match: Match | null;
  tournamentId: string;
  tournament: Tournament;
  categories: Category[];
  /** Shows "End match early" (walkover or retirement). Off for shared-PIN scorers (PD-7). */
  canEndEarly?: boolean;
}>(), { canEndEarly: true });

const emit = defineEmits<{
  'update:modelValue': [value: boolean];
  'saved': [];
}>();

const scoringStore = useScoringStore();
const notificationStore = useNotificationStore();
const { getMatchDisplayName } = useMatchDisplay();
const { getParticipantName } = useParticipantResolver();
const { xs } = useDisplay();

type ScoreCell = number | string | null;
interface ScoreRow { score1: ScoreCell; score2: ScoreCell }

const loading = ref(false);
const manualScores = ref<ScoreRow[]>([]);
const touched = ref<boolean[]>([]);
const showWalkoverDialog = ref(false);

const scoringConfig = computed<ScoringConfig>(() => {
  const category = props.categories.find(c => c.id === props.match?.categoryId);
  return resolveMatchScoringConfig(props.tournament.settings, category, props.match?.stageId);
});

const name1 = computed(() => props.match?.participant1Name || getParticipantName(props.match?.participant1Id));
const name2 = computed(() => props.match?.participant2Name || getParticipantName(props.match?.participant2Id));

const toScore = (value: ScoreCell): number | null => {
  if (value === null || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
};

const validation = computed(() => validateMatchEntry(
  manualScores.value.map((row) => ({ score1: toScore(row.score1), score2: toScore(row.score2) })),
  scoringConfig.value,
));

const rowError = (index: number): string | undefined =>
  (touched.value[index] ? validation.value.rowErrors[index] : null) ?? undefined;
const showMatchError = computed(() => touched.value.some(Boolean) && validation.value.matchError !== null);
const hasVisibleError = computed(() => showMatchError.value || touched.value.some((_, index) => rowError(index) !== undefined));

/** Resets the form each time the dialog opens, including a mount that starts open (CP-049). */
const onOpenChange = (isOpen: boolean): void => {
  if (!isOpen) {
    showWalkoverDialog.value = false;
    return;
  }
  if (!props.match) return;

  const count = scoringConfig.value.gamesPerMatch;
  const rows: ScoreRow[] = Array.from({ length: count }, () => ({ score1: null, score2: null }));
  props.match.scores?.slice(0, count).forEach((game, index) => {
    if (game.score1 > 0 || game.score2 > 0) rows[index] = { score1: game.score1, score2: game.score2 };
  });
  manualScores.value = rows;
  // Nothing is flagged on open: a pre-filled game may still be in play. Blur or Save checks the rows.
  touched.value = rows.map(() => false);
};
watch(() => props.modelValue, onOpenChange, { immediate: true });

const markTouched = (index: number): void => {
  touched.value = touched.value.map((value, i) => (i === index ? true : value));
};

const reasonOf = (error: unknown, fallback: string): string => (
  error instanceof Error && error.message ? error.message : fallback
);

async function submitScores(): Promise<void> {
  if (!props.match) return;
  touched.value = touched.value.map(() => true);
  const result = validation.value;
  if (!result.isValid) return;

  loading.value = true;
  try {
    const match = props.match;
    const games = result.games.map((g) => ({
      gameNumber: g.gameNumber,
      score1: g.score1,
      score2: g.score2,
      isComplete: true,
      winnerId: g.winner === 1 ? match.participant1Id : match.participant2Id,
    }));

    await scoringStore.submitManualScores(
      props.tournamentId,
      match.id,
      games,
      match.categoryId,
      match.levelId
    );

    notificationStore.showToast('success', 'Scores saved');
    emit('saved');
    emit('update:modelValue', false);
  } catch (error: unknown) {
    console.error('Error saving manual scores:', error);
    notificationStore.showToast('error', `Score not saved. ${reasonOf(error, 'Please try again.')}`);
  } finally {
    loading.value = false;
  }
}

async function submitWalkover(winnerId: string, outcome: EarlyEndOutcome): Promise<void> {
  if (!props.match) return;

  loading.value = true;
  try {
    await scoringStore.recordWalkover(
      props.tournamentId,
      props.match.id,
      winnerId,
      props.match.categoryId,
      props.match.levelId,
      outcome === 'retired' ? 'withdrawal' : 'no_show',
      undefined,
      outcome,
    );

    const winner = winnerId === props.match.participant1Id ? name1.value : name2.value;
    showWalkoverDialog.value = false;
    notificationStore.showToast('success', outcome === 'retired' ? `Retirement recorded. ${winner} wins.` : `Walkover recorded. ${winner} wins.`);
    emit('saved');
    emit('update:modelValue', false);
  } catch (error: unknown) {
    console.error('Error ending the match early:', error);
    notificationStore.showToast('error', `Could not record the result. ${reasonOf(error, 'Please try again.')}`);
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <BaseDialog
    :model-value="modelValue"
    title="Enter final score"
    max-width="500"
    @update:model-value="$emit('update:modelValue', $event)"
  >
    <div
      v-if="match"
      class="mb-2"
    >
      <div class="text-subtitle-1 font-weight-bold mb-1">
        {{ getMatchDisplayName(match) }}
      </div>
      <p class="text-body-2 text-medium-emphasis mb-3">
        Enter each finished game. Leave game {{ manualScores.length }} empty if it was not played.
      </p>
      <div class="manual-grid manual-grid--head text-caption font-weight-medium">
        <span
          v-if="!xs"
          class="manual-grid__label"
        />
        <span class="manual-grid__name">{{ name1 }}</span>
        <span class="manual-grid__name">{{ name2 }}</span>
      </div>
    </div>

    <v-form @submit.prevent="submitScores">
      <div
        v-for="(game, index) in manualScores"
        :key="index"
        class="mb-3"
        :data-testid="`manual-row-${index + 1}`"
      >
        <span
          v-if="xs"
          class="text-caption text-medium-emphasis d-block mb-1"
        >Game {{ index + 1 }}</span>
        <div class="manual-grid">
          <span
            v-if="!xs"
            class="manual-grid__label text-caption text-medium-emphasis"
          >Game {{ index + 1 }}</span>
          <v-text-field
            v-model.number="game.score1"
            type="number"
            inputmode="numeric"
            min="0"
            :max="scoringConfig.maxPoints ?? undefined"
            variant="outlined"
            density="compact"
            hide-details
            :error="Boolean(rowError(index))"
            :aria-label="`Game ${index + 1}, ${name1}`"
            class="centered-input"
            @blur="markTouched(index)"
          />
          <v-text-field
            v-model.number="game.score2"
            type="number"
            inputmode="numeric"
            min="0"
            :max="scoringConfig.maxPoints ?? undefined"
            variant="outlined"
            density="compact"
            hide-details
            :error="Boolean(rowError(index))"
            :aria-label="`Game ${index + 1}, ${name2}`"
            class="centered-input"
            @blur="markTouched(index)"
          />
        </div>
        <div
          v-if="rowError(index)"
          class="text-caption text-error mt-1"
          role="alert"
        >
          {{ rowError(index) }}
        </div>
      </div>
      <div
        v-if="showMatchError"
        class="text-caption text-error"
        role="alert"
      >
        {{ validation.matchError }}
      </div>
    </v-form>

    <template #actions>
      <div
        class="manual-score__actions"
        :class="{ 'manual-score__actions--stacked': xs }"
      >
        <v-btn
          v-if="canEndEarly"
          color="warning"
          variant="text"
          prepend-icon="mdi-flag"
          :disabled="loading || !match"
          @click="showWalkoverDialog = true"
        >
          End match early
        </v-btn>
        <v-spacer v-if="!xs" />
        <v-btn
          variant="text"
          :disabled="loading"
          @click="$emit('update:modelValue', false)"
        >
          Cancel
        </v-btn>
        <v-btn
          color="primary"
          variant="flat"
          :loading="loading"
          :disabled="loading || hasVisibleError"
          @click="submitScores"
        >
          Save Scores
        </v-btn>
      </div>
    </template>
  </BaseDialog>

  <WalkoverDialog
    v-if="canEndEarly"
    v-model="showWalkoverDialog"
    :match="match"
    :loading="loading"
    @confirm="submitWalkover"
  />
</template>

<style scoped>
.manual-score__actions {
  display: flex;
  align-items: center;
  gap: var(--cm-space-2);
  width: 100%;
}

/* Phone: the three actions stack, primary first, with End match early in full view. */
.manual-score__actions--stacked {
  flex-direction: column-reverse;
  align-items: stretch;
}

.centered-input :deep(input) {
  text-align: center;
}

.manual-grid {
  display: grid;
  grid-template-columns: 64px 1fr 1fr;
  gap: 12px;
  align-items: center;
}

.manual-grid__name {
  text-align: center;
  overflow-wrap: anywhere;
}

@media (max-width: 599px) {
  .manual-grid {
    grid-template-columns: 1fr 1fr;
  }
}
</style>
