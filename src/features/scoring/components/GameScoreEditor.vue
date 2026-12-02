<script setup lang="ts">
import { computed } from 'vue';
import type { GameScore, ScoringConfig } from '@/types';
import { describeGameScoreProblem, validateCompletedGameScore } from '@courtmastr/domain';

interface Props {
  modelValue: GameScore[];
  participant1Id?: string;
  participant2Id?: string;
  participant1Name: string;
  participant2Name: string;
  scoringConfig: ScoringConfig;
}

const props = defineProps<Props>();
const emit = defineEmits<{
  (e: 'update:modelValue', value: GameScore[]): void;
  (e: 'change'): void;
  (e: 'game-complete', game: GameScore): void;
}>();

const games = computed({
  get: () => props.modelValue,
  set: (value) => emit('update:modelValue', value),
});

function addGame() {
  const newGame: GameScore = {
    gameNumber: games.value.length + 1,
    score1: 0,
    score2: 0,
    isComplete: false,
  };
  games.value = [...games.value, newGame];
  emit('change');
}

function removeGame(index: number) {
  const newGames = [...games.value];
  newGames.splice(index, 1);
  
  // Renumber remaining games
  newGames.forEach((game, i) => {
    game.gameNumber = i + 1;
  });
  
  games.value = newGames;
  emit('change');
}

function updateScore(gameIndex: number, player: 'score1' | 'score2', value: number) {
  const newGames = [...games.value];
  const game = { ...newGames[gameIndex] };
  
  game[player] = Math.max(0, value);
  
  const validation = validateCompletedGameScore(game.score1, game.score2, props.scoringConfig);

  if (validation.isValid) {
    game.isComplete = true;
    game.winnerId = game.score1 > game.score2 ? props.participant1Id : props.participant2Id;
    emit('game-complete', game);
  } else {
    game.isComplete = false;
    game.winnerId = undefined;
  }
  
  newGames[gameIndex] = game;
  games.value = newGames;
  emit('change');
}

/** The R2 message for a filled game that is not a final score (#279); none for an empty 0-0 row. */
function rowProblem(game: GameScore): string | null {
  if (game.score1 === 0 && game.score2 === 0) return null;
  return describeGameScoreProblem(game.gameNumber, game.score1, game.score2, props.scoringConfig);
}

function getWinnerName(game: GameScore): string {
  if (!game.isComplete || !game.winnerId) return '';
  return game.winnerId === props.participant1Id ? props.participant1Name : props.participant2Name;
}

function canRemoveGame(index: number): boolean {
  return games.value.length > 1 || index === games.value.length - 1;
}

function canAddGame(): boolean {
  const completedGames = games.value.filter(g => g.isComplete).length;
  return completedGames < props.scoringConfig.gamesPerMatch;
}
</script>

<template>
  <div class="game-score-editor">
    <div
      v-for="(game, index) in games"
      :key="index"
      class="game-row mb-3"
    >
      <v-row
        align="center"
        no-gutters
      >
        <v-col
          cols="2"
          class="text-center"
        >
          <span class="text-subtitle-2">Game {{ game.gameNumber }}</span>
        </v-col>

        <v-col cols="3">
          <v-text-field
            :model-value="game.score1"
            type="number"
            :label="participant1Name"
            :aria-label="`Game ${game.gameNumber}, ${participant1Name}`"
            density="compact"
            hide-details
            inputmode="numeric"
            min="0"
            :max="scoringConfig.maxPoints ?? undefined"
            :error="Boolean(rowProblem(game))"
            @update:model-value="(val: string | number) => updateScore(index, 'score1', Number(val))"
          />
        </v-col>

        <v-col
          cols="1"
          class="text-center"
        >
          <span class="text-h6">-</span>
        </v-col>

        <v-col cols="3">
          <v-text-field
            :model-value="game.score2"
            type="number"
            :label="participant2Name"
            :aria-label="`Game ${game.gameNumber}, ${participant2Name}`"
            density="compact"
            hide-details
            inputmode="numeric"
            min="0"
            :max="scoringConfig.maxPoints ?? undefined"
            :error="Boolean(rowProblem(game))"
            @update:model-value="(val: string | number) => updateScore(index, 'score2', Number(val))"
          />
        </v-col>

        <v-col
          cols="2"
          class="text-center"
        >
          <v-chip
            v-if="game.isComplete"
            color="success"
            size="small"
            density="compact"
          >
            {{ getWinnerName(game) }} wins
          </v-chip>
          <v-chip
            v-else
            color="grey"
            size="small"
            density="compact"
            variant="outlined"
          >
            In Progress
          </v-chip>
        </v-col>

        <v-col
          cols="1"
          class="text-right"
        >
          <v-btn
            v-if="canRemoveGame(index)"
            icon="mdi-delete"
            size="small"
            variant="text"
            color="error"
            density="compact"
            :aria-label="`Remove game ${index + 1}`"
            @click="removeGame(index)"
          />
        </v-col>
      </v-row>
      <div
        v-if="rowProblem(game)"
        class="text-caption text-error mt-1 px-2"
        role="alert"
      >
        {{ rowProblem(game) }}
      </div>
    </div>

    <v-btn
      v-if="canAddGame()"
      color="primary"
      variant="text"
      prepend-icon="mdi-plus"
      size="small"
      @click="addGame"
    >
      Add Game
    </v-btn>
  </div>
</template>

<style scoped>
.game-score-editor {
  max-width: 100%;
}

.game-row {
  padding: 8px;
  border: 1px solid var(--cm-line);
  border-radius: var(--cm-radius-control);
  background-color: var(--cm-surface);
}

.game-row:hover {
  background-color: var(--cm-bg);
}
</style>
