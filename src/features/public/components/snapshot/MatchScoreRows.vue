<script setup lang="ts">
import { computed } from 'vue';
import { earlyEndNote, isPlaceholderName, scoreGames, sideName, winningSide } from '@/features/public/utils/publicMatch';
import type { MatchSnapshot } from '@/types';

// Two player rows of a scoreline (design review items 7 and 8): name on the left, one fixed-width tabular column
// per game on the right. The winner is marked by weight and a check icon, never by colour alone.
interface Props {
  match: MatchSnapshot;
  /** Text for a side whose player is not known yet ("Bye", "Winner of QF2"); else "To be decided" (item 8). */
  slotLabels?: Partial<Record<1 | 2, string>>;
}

const props = withDefaults(defineProps<Props>(), {
  slotLabels: () => ({}),
});

const games = computed(() => scoreGames(props.match.score));
const winner = computed(() => winningSide(props.match));
// "ret." or "W/O" next to the side that stopped (Item 5), so a retirement never reads as a played-out match.
const note = computed(() => earlyEndNote(props.match.score));

const rows = computed(() =>
  ([1, 2] as const).map((side) => {
    const raw = side === 1 ? props.match.player1 : props.match.player2;
    const placeholder = isPlaceholderName(raw);
    // The empty side of a BYE did not lose a match: it reads "Bye" at the placeholder's 60% opacity only.
    const bye = placeholder && props.match.bye === true;
    return {
      side,
      name: placeholder ? (props.slotLabels[side] ?? sideName(raw)) : sideName(raw),
      placeholder,
      bye,
      won: winner.value === side,
      lost: winner.value !== undefined && winner.value !== side && !bye,
      games: games.value.map(([a, b]) => ({ points: side === 1 ? a : b, won: side === 1 ? a > b : b > a })),
      note: winner.value !== undefined && winner.value !== side ? note.value : null,
    };
  }),
);
</script>

<template>
  <div
    class="score-rows"
    aria-hidden="true"
  >
    <div
      v-for="row in rows"
      :key="row.side"
      class="score-row"
      :class="{ 'score-row--won': row.won, 'score-row--lost': row.lost }"
      :data-testid="`score-row-${row.side}`"
    >
      <span
        class="score-row__name"
        :class="{ 'score-row__name--placeholder': row.placeholder, 'score-row__name--bye': row.bye }"
        :data-testid="row.placeholder ? `score-row-slot-${row.side}` : undefined"
      >{{ row.name }}</span>
      <v-icon
        v-if="row.won"
        size="14"
        class="score-row__check"
        data-testid="score-row-winner"
      >
        mdi-check
      </v-icon>
      <span class="score-row__games">
        <span
          v-for="(game, gi) in row.games"
          :key="gi"
          class="score-row__game"
          :class="{ 'score-row__game--won': game.won }"
        >{{ game.points }}</span>
        <span
          v-if="row.note"
          class="score-row__note"
          data-testid="score-row-note"
        >{{ row.note }}</span>
      </span>
    </div>
  </div>
</template>

<style scoped>
.score-rows {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.score-row {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  font-size: 14px;
  line-height: 1.4;
  color: rgba(255, 255, 255, 0.9);
}
.score-row--won {
  font-weight: 700;
  color: #fff;
}
.score-row--lost {
  opacity: 0.7;
}
.score-row__name {
  flex: 0 1 auto;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.score-row__name--placeholder {
  font-style: italic;
  font-weight: 400;
  opacity: 0.6;
}
.score-row__name--bye {
  font-style: normal;
}
.score-row__check {
  flex-shrink: 0;
}
.score-row__games {
  margin-left: auto;
  display: flex;
  gap: 4px;
  flex-shrink: 0;
}
.score-row__game {
  width: 28px;
  text-align: right;
  font-family: 'Barlow Condensed', 'Inter', sans-serif;
  font-size: 1.1em;
  font-variant-numeric: tabular-nums;
  font-weight: 600;
}
.score-row__game--won {
  font-weight: 700;
}
.score-row__note {
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
}
</style>
