<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import type { GameScore, ScoringConfig } from '@/types';
import { useNotificationStore } from '@/stores/notifications';
import { useScoringStore } from '@/stores/scoring';
import { useTournamentStore } from '@/stores/tournaments';
import GameScoreEditor from './GameScoreEditor.vue';
import CorrectionImpactPanel from './CorrectionImpactPanel.vue';
import { listChanged, revisionSummary, type CorrectionChoice, type CorrectionOutcome, type ResultRevision } from '@/features/scoring/correctionOutcome';
import { getGamesNeeded, validateCompletedGameScore, validateMatchEntry } from '@courtmastr/domain';
import { useParticipantResolver } from '@/composables/useParticipantResolver';
import { logger } from '@/utils/logger';

interface Props {
  modelValue: boolean;
  match: any; // Using any temporarily as it's a mix of Match and extra UI fields
  tournamentId: string;
  categoryId?: string;
  scoringConfig: ScoringConfig;
}

const props = defineProps<Props>();
const emit = defineEmits(['update:modelValue', 'corrected']);

const scoringStore = useScoringStore();
const notificationStore = useNotificationStore();
const tournamentStore = useTournamentStore();
const { getParticipantName } = useParticipantResolver();

const editedScores = ref<GameScore[]>([]);
// The scores a correction must differ from: the match's result, or the current revision's after "Start again".
const baselineScores = ref<GameScore[]>([]);
const selectedWinnerId = ref<string | undefined>(undefined);
const correctionReason = ref('');
/** A quick-reason chip, kept apart from the typed note and joined to it on send. */
const quickReason = ref<string | null>(null);
const correctionType = ref<'manual' | 'correction'>('correction');
const validationErrors = ref<string[]>([]);
const validationWarnings = ref<string[]>([]);
const isSubmitting = ref(false);
// Spec 04: the revision the organizer is correcting, the answer that needs their decision, and the history.
const expectedRevision = ref(1);
const outcome = ref<CorrectionOutcome | undefined>(undefined);
const changedList = ref(false);
const choice = ref<CorrectionChoice | null>(null);
const revisions = ref<ResultRevision[]>([]);
const failure = ref<string | null>(null);
const redrawSnackbar = ref(false);

const quickReasons = [
  'Live Entry Error',
  'Not Scored in App',
  'Score Flip (P1/P2)',
  'Disputed Result',
  'Technical Issue',
  'Refusal to Play',
];

const showDialog = computed({
  get: () => props.modelValue,
  set: (value) => emit('update:modelValue', value),
});

const participant1Name = computed(() => {
  if (!props.match?.participant1Id) return 'Player 1';
  return props.match.participant1Name || getParticipantName(props.match.participant1Id);
});

const participant2Name = computed(() => {
  if (!props.match?.participant2Id) return 'Player 2';
  return props.match.participant2Name || getParticipantName(props.match.participant2Id);
});

// "Men's Singles · Round 1 · M3": the event and the match, never an id (#296).
const matchEyebrow = computed(() => {
  const categoryId = props.categoryId ?? props.match?.categoryId;
  const eventName = tournamentStore.categories.find((c) => c.id === categoryId)?.name ?? 'Event';
  const parts = [eventName];
  if (props.match?.round) parts.push(`Round ${props.match.round}`);
  if (props.match?.matchNumber) parts.push(`M${props.match.matchNumber}`);
  return parts.join(' · ');
});

const firstEnteredLabel = computed(() => {
  if (!props.match?.completedAt) return 'Not finished yet';
  const time = new Date(props.match.completedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return `First entered ${time}`;
});

const winnerOptions = computed(() => [
  { title: participant1Name.value, value: props.match?.participant1Id },
  { title: participant2Name.value, value: props.match?.participant2Id },
]);

const hasErrors = computed(() => validationErrors.value.length > 0);
const hasWarnings = computed(() => validationWarnings.value.length > 0);
// "Live Entry Error: umpire sheet says 21-19", never the two run together.
const fullReason = computed(() => [quickReason.value, correctionReason.value.trim()].filter(Boolean).join(': '));
// The winner follows the scores (the API decides it from them), so a correction must change a game score.
const scoresChanged = computed(() => {
  const before = baselineScores.value;
  const after = editedScores.value;
  return after.length !== before.length || after.some((g, i) => g.score1 !== before[i].score1 || g.score2 !== before[i].score2);
});
const unchangedCorrection = computed(() => correctionType.value === 'correction' && !scoresChanged.value);
const canSubmit = computed(() => {
  if (hasErrors.value) return false;
  if (fullReason.value.length < 3) return false;
  if (unchangedCorrection.value) return false;
  if (editedScores.value.length === 0) return false;
  return true;
});

watch(() => props.match, (newMatch) => {
  if (newMatch) {
    editedScores.value = JSON.parse(JSON.stringify(newMatch.scores || []));
    baselineScores.value = JSON.parse(JSON.stringify(newMatch.scores || []));
    selectedWinnerId.value = newMatch.winnerId;
    correctionReason.value = '';
    quickReason.value = null;
    expectedRevision.value = newMatch.resultRevision ?? 1;
    outcome.value = undefined;
    changedList.value = false;
    choice.value = null;
    failure.value = null;
    // Default to correction if status was already completed
    correctionType.value = (newMatch.status === 'completed' || newMatch.status === 'walkover') 
      ? 'correction' 
      : 'manual';
    validateScores();
  }
}, { immediate: true });

watch(() => [props.modelValue, props.match?.id] as const, async ([open, matchId]) => {
  if (!open || !matchId) return;
  revisions.value = await scoringStore.listRevisions(props.tournamentId, matchId);
}, { immediate: true });

const impact = computed(() => (outcome.value?.kind === 'confirm' || outcome.value?.kind === 'choose' ? outcome.value : undefined));
const stale = computed(() => (outcome.value?.kind === 'stale' ? outcome.value : undefined));
const submitLabel = computed(() => {
  if (outcome.value?.kind === 'confirm') return 'Reset these matches and save';
  if (outcome.value?.kind === 'choose') return 'Save';
  return 'Confirm & Log Changes';
});
const canSend = computed(() => {
  if (stale.value) return false;
  if (outcome.value?.kind === 'choose') return choice.value !== null;
  return canSubmit.value;
});
const bracketsRoute = computed(() => ({
  name: 'tournament-brackets',
  params: { tournamentId: props.tournamentId },
  query: { category: props.categoryId ?? props.match?.categoryId },
}));

watch(editedScores, () => {
  validateScores();
  determineWinnerFromScores();
}, { deep: true });

function applyQuickReason(reason: string) {
  quickReason.value = quickReason.value === reason ? null : reason;
}

function determineWinnerFromScores() {
  if (!props.match) return;

  const gamesNeeded = getGamesNeeded(props.scoringConfig);
  let p1Wins = 0;
  let p2Wins = 0;

  for (const game of editedScores.value) {
    if (game.isComplete && game.winnerId) {
      if (game.winnerId === props.match.participant1Id) p1Wins++;
      else if (game.winnerId === props.match.participant2Id) p2Wins++;
    }
  }

  if (p1Wins >= gamesNeeded) {
    selectedWinnerId.value = props.match.participant1Id;
  } else if (p2Wins >= gamesNeeded) {
    selectedWinnerId.value = props.match.participant2Id;
  } else {
    selectedWinnerId.value = undefined;
  }
}

function validateScores() {
  if (!props.match) return;

  // Rule R2 for every filled game and a decided match (#279): the same check the API runs.
  const result = validateMatchEntry(
    editedScores.value.map((game) => ({ score1: game.score1, score2: game.score2 })),
    props.scoringConfig,
  );
  const errors = result.rowErrors.filter((error): error is string => error !== null);
  if (errors.length === 0 && result.matchError) errors.push(result.matchError);

  validationErrors.value = errors;
  validationWarnings.value = [];
}

function handleGameComplete(game: GameScore) {
  const validation = validateCompletedGameScore(game.score1, game.score2, props.scoringConfig);
  if (validation.isValid) {
    game.isComplete = true;
    game.winnerId = game.score1 > game.score2 
      ? props.match?.participant1Id 
      : props.match?.participant2Id;
  }
}

async function submitCorrection() {
  if (!props.match || !canSend.value) return;

  isSubmitting.value = true;
  failure.value = null;
  const previous = outcome.value;
  const sentChoice: CorrectionChoice | undefined = previous?.kind === 'confirm' ? 'confirm_reset' : previous?.kind === 'choose' ? choice.value ?? undefined : undefined;

  try {
    const next = await scoringStore.correctResult(
      props.tournamentId,
      props.match.id,
      {
        scores: editedScores.value,
        reason: fullReason.value,
        expectedRevision: expectedRevision.value,
        ...(sentChoice ? { choice: sentChoice } : {}),
        // The organizer confirms exactly the list they were shown.
        ...(previous?.kind === 'confirm' ? { confirmedAffected: previous.affected.map((row) => row.matchId) } : {}),
      },
      previous,
    );

    if (next.kind === 'saved') {
      notificationStore.showToast('success', 'Result corrected');
      if (next.redrawIds.length > 0) redrawSnackbar.value = true;
      emit('corrected');
      showDialog.value = false;
      return;
    }
    if (next.kind === 'failed') {
      failure.value = sentChoice === 'reopen_and_redraw'
        ? `${next.message} If the draw was removed, the correction was not saved. Save again.`
        : next.message;
      return;
    }
    changedList.value = listChanged(previous, next);
    if (next.kind === 'choose' && next.redrawBlocked && choice.value === 'reopen_and_redraw') choice.value = null;
    outcome.value = next;
  } catch (err) {
    logger.error('Error correcting result:', err);
    failure.value = err instanceof Error && err.message ? err.message : 'Not saved. Please try again.';
  } finally {
    isSubmitting.value = false;
  }
}

/** After a 412: take the current result's scores and revision, keep the reason, and edit again. Nothing is sent. */
function startAgainFromCurrent() {
  const current = stale.value;
  if (!current) return;
  // The other organizer withdrew the result (a void revision): there is no result left to correct here.
  if (current.current?.kind === 'void') {
    notificationStore.showToast('info', 'The result was withdrawn. The match is no longer final.');
    showDialog.value = false;
    return;
  }
  const games = current.current?.games ?? props.match?.scores ?? [];
  editedScores.value = JSON.parse(JSON.stringify(games));
  baselineScores.value = JSON.parse(JSON.stringify(games));
  expectedRevision.value = current.currentRevision ?? props.match?.resultRevision ?? expectedRevision.value;
  outcome.value = undefined;
  choice.value = null;
  changedList.value = false;
  void scoringStore.listRevisions(props.tournamentId, props.match.id).then((list) => { revisions.value = list; });
}

function backToEdit() {
  outcome.value = undefined;
  choice.value = null;
  changedList.value = false;
}

function cancelCorrection() {
  showDialog.value = false;
}

function onScoreChange() {
  validateScores();
}

function onGameComplete(game: GameScore) {
  handleGameComplete(game);
  validateScores();
}
</script>

<template>
  <v-dialog
    v-model="showDialog"
    max-width="700"
    persistent
  >
    <v-card class="correction-dialog-card">
      <v-toolbar
        color="surface"
        flat
        class="correction-dialog-toolbar"
      >
        <v-toolbar-title class="text-h6 font-weight-bold d-flex align-center">
          <v-icon
            start
            color="warning"
            class="mr-2"
          >
            mdi-clipboard-edit-outline
          </v-icon>
          Correct score
        </v-toolbar-title>
        <v-spacer />
        <v-btn
          icon
          aria-label="Close correction dialog"
          @click="cancelCorrection"
        >
          <v-icon>mdi-close</v-icon>
        </v-btn>
      </v-toolbar>

      <v-card-text
        v-if="match"
        class="pa-6"
      >
        <v-alert
          v-if="stale"
          type="warning"
          variant="tonal"
          class="mb-6 rounded-lg"
          data-testid="stale-banner"
        >
          <div class="font-weight-bold">
            Someone else changed this result
          </div>
          <div
            v-if="stale.current"
            class="text-body-2"
          >
            {{ revisionSummary(stale.current) }}
          </div>
          <v-btn
            class="mt-2 text-none"
            variant="outlined"
            size="small"
            data-testid="start-again"
            @click="startAgainFromCurrent"
          >
            Start again from the current result
          </v-btn>
        </v-alert>

        <v-alert
          v-if="failure"
          type="error"
          variant="tonal"
          density="compact"
          class="mb-6 rounded-lg"
          data-testid="correction-failure"
        >
          {{ failure }}
        </v-alert>

        <correction-impact-panel
          v-if="impact"
          v-model="choice"
          :outcome="impact"
          :list-changed="changedList"
        />

        <template v-else>
          <v-alert
            v-if="match.corrected"
            type="warning"
            variant="tonal"
            density="compact"
            border="start"
            class="mb-6 rounded-lg"
            icon="mdi-history"
          >
            This match has been corrected <strong>{{ match.correctionCount }}</strong> time(s) previously.
          </v-alert>

          <!-- Match Header -->
          <div class="match-context-header mb-6 pa-4 rounded-xl d-flex align-center">
            <div class="match-info">
              <div class="text-overline text-primary font-weight-bold mb-1">
                {{ matchEyebrow }}
              </div>
              <div class="text-h5 font-weight-black d-flex align-center flex-wrap ga-3">
                <span>{{ participant1Name }}</span>
                <v-chip
                  size="x-small"
                  variant="outlined"
                  class="px-2"
                >
                  VS
                </v-chip>
                <span>{{ participant2Name }}</span>
              </div>
            </div>
            <v-spacer />
            <div class="text-right d-none d-sm-block">
              <div class="text-body-2 font-weight-bold">
                {{ firstEnteredLabel }}
              </div>
              <div
                class="text-caption"
                data-testid="revision-label"
              >
                Revision {{ expectedRevision }}
              </div>
            </div>
          </div>

          <v-divider class="mb-6" />

          <!-- Correction Type -->
          <div class="mb-6">
            <div class="text-subtitle-2 font-weight-bold mb-3 d-flex align-center">
              <v-icon
                start
                size="18"
                color="primary"
              >
                mdi-tag-outline
              </v-icon>
              Correction Type
            </div>
            <v-btn-toggle
              v-model="correctionType"
              mandatory
              color="primary"
              variant="outlined"
              density="compact"
              class="correction-type-toggle"
            >
              <v-btn
                value="manual"
                prepend-icon="mdi-account-edit"
                class="flex-grow-1"
              >
                Manual Entry
                <v-tooltip
                  activator="parent"
                  location="top"
                >
                  Not scored in app / Post-match entry
                </v-tooltip>
              </v-btn>
              <v-btn
                value="correction"
                prepend-icon="mdi-auto-fix"
                class="flex-grow-1"
              >
                Live Correction
                <v-tooltip
                  activator="parent"
                  location="top"
                >
                  Fixing error in live scorekeeping
                </v-tooltip>
              </v-btn>
            </v-btn-toggle>
          </div>

          <!-- Score Editor Section -->
          <div class="mb-6">
            <div class="text-subtitle-2 font-weight-bold mb-4 d-flex align-center">
              <v-icon
                start
                size="18"
                color="primary"
              >
                mdi-numeric-0-box-multiple-outline
              </v-icon>
              Adjust Game Scores
            </div>
            <div class="glass-container pa-4 rounded-xl">
              <game-score-editor
                v-model="editedScores"
                :participant1-id="match.participant1Id"
                :participant2-id="match.participant2Id"
                :participant1-name="participant1Name"
                :participant2-name="participant2Name"
                :scoring-config="scoringConfig"
                @change="onScoreChange"
                @game-complete="onGameComplete"
              />
            </div>
          </div>

          <v-row>
            <v-col
              cols="12"
              md="6"
            >
              <div class="text-subtitle-2 font-weight-bold mb-2">
                Winner
              </div>
              <v-text-field
                :model-value="winnerOptions.find((o) => o.value === selectedWinnerId)?.title ?? 'Not decided yet'"
                label="Decided by the scores"
                readonly
                variant="outlined"
                density="comfortable"
                prepend-inner-icon="mdi-trophy"
                hint="To change the winner, change the game scores."
                persistent-hint
                rounded="lg"
                data-testid="winner-from-scores"
              />
            </v-col>
            <v-col
              cols="12"
              md="6"
            >
              <v-alert
                v-if="match.winnerId !== selectedWinnerId"
                color="error"
                variant="tonal"
                density="compact"
                icon="mdi-alert-circle"
                class="h-100 d-flex align-center rounded-lg"
              >
                <div class="text-caption font-weight-bold">
                  Warning: This will change the match winner and may affect bracket progression!
                </div>
              </v-alert>
            </v-col>
          </v-row>

          <v-divider class="my-6" />

          <!-- Reason & Polish -->
          <div class="mb-6">
            <div class="text-subtitle-2 font-weight-bold mb-3 d-flex align-center">
              <v-icon
                start
                size="18"
                color="primary"
              >
                mdi-message-text-outline
              </v-icon>
              Reason for Change *
            </div>
          
            <div class="quick-reasons mb-3">
              <v-chip
                v-for="reason in quickReasons"
                :key="reason"
                size="small"
                :variant="quickReason === reason ? 'flat' : 'tonal'"
                color="primary"
                class="mr-2 mb-2 quick-reason-chip"
                @click="applyQuickReason(reason)"
              >
                {{ reason }}
              </v-chip>
            </div>

            <v-textarea
              v-model="correctionReason"
              label="Audit Notes"
              placeholder="Provide a brief explanation for this record change..."
              rows="3"
              counter="500"
              maxlength="500"
              variant="outlined"
              rounded="lg"
              :rules="[(v: string) => !!v || !!quickReason || 'Reason is required']"
            />
            <v-alert
              v-if="unchangedCorrection"
              type="info"
              variant="tonal"
              density="compact"
              class="rounded-lg"
              data-testid="unchanged-scores"
            >
              The scores are the same as the current result. Change a game score to correct it.
            </v-alert>
          </div>

          <v-expand-transition>
            <div v-if="hasErrors || hasWarnings">
              <v-alert
                v-if="hasErrors"
                type="error"
                variant="tonal"
                density="compact"
                class="mb-4 rounded-lg"
              >
                <div
                  v-for="error in validationErrors"
                  :key="error"
                  class="text-caption"
                >
                  {{ error }}
                </div>
              </v-alert>

              <v-alert
                v-if="hasWarnings && !hasErrors"
                type="warning"
                variant="tonal"
                density="compact"
                class="mb-4 rounded-lg"
              >
                <div
                  v-for="warning in validationWarnings"
                  :key="warning"
                  class="text-caption"
                >
                  {{ warning }}
                </div>
              </v-alert>
            </div>
          </v-expand-transition>

          <div
            v-if="revisions.length > 0"
            class="mb-2"
            data-testid="revision-history"
          >
            <div class="text-subtitle-2 font-weight-bold mb-2">
              History
            </div>
            <div
              v-for="revision in revisions"
              :key="revision.number"
              class="text-caption"
            >
              {{ revisionSummary(revision) }} · {{ revision.recordedBy }} · {{ new Date(revision.recordedAt).toLocaleString() }}
            </div>
          </div>
        </template>
      </v-card-text>

      <v-divider />

      <v-card-actions class="pa-6">
        <v-btn
          v-if="impact"
          variant="text"
          class="rounded-lg text-none"
          data-testid="back-to-edit"
          @click="backToEdit"
        >
          Back
        </v-btn>
        <v-spacer />
        <v-btn
          variant="text"
          class="px-6 rounded-lg text-none"
          @click="cancelCorrection"
        >
          Discard
        </v-btn>
        <v-btn
          color="warning"
          :disabled="!canSend"
          :loading="isSubmitting"
          variant="elevated"
          elevation="3"
          class="px-8 rounded-lg text-none font-weight-bold"
          append-icon="mdi-check-all"
          data-testid="submit-correction"
          @click="submitCorrection"
        >
          {{ submitLabel }}
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
  <v-snackbar
    v-model="redrawSnackbar"
    timeout="10000"
    data-testid="redraw-snackbar"
  >
    The draw was removed. Generate it again from the corrected results.
    <template #actions>
      <v-btn
        variant="text"
        :to="bracketsRoute"
      >
        Generate again
      </v-btn>
    </template>
  </v-snackbar>
</template>

<style scoped>
.correction-dialog-card {
  border-radius: 24px;
  overflow: hidden;
  background: rgb(var(--v-theme-surface));
}

.correction-dialog-toolbar {
  background: rgb(var(--v-theme-surface)) !important;
  border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity));
}

.match-context-header {
  background: rgba(var(--v-theme-primary), 0.05);
  border: 1px solid rgba(var(--v-theme-primary), 0.1);
}

.glass-container {
  background: rgba(var(--v-theme-surface), 0.5);
  backdrop-filter: blur(8px);
  border: 1px solid rgba(var(--v-theme-on-surface), 0.08);
}

.correction-type-toggle {
  width: 100%;
  border-radius: 12px;
}

.quick-reason-chip {
  transition: all 0.2s cubic-bezier(0.4, 0, 0.2, 1);
  font-weight: 500;
}

.quick-reason-chip:hover {
  transform: translateY(-1px);
  background: rgba(var(--v-theme-primary), 0.15) !important;
}

.text-h5 {
  font-family: 'Barlow Condensed', sans-serif;
  letter-spacing: -0.01em;
}

:deep(.v-btn--active) {
  font-weight: 800 !important;
}

:deep(.v-field--variant-outlined) {
  border-radius: 12px;
}
</style>
