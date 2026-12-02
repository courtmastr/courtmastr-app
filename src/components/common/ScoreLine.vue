<script setup lang="ts">
// One score layout for staff screens and dark surfaces (redesign PR 3, finding 12, QA-20): two rows, a name, the
// games won and the points, a serve marker and the winner in bold. Columns are always labelled: "Games" plus
// "Game n pts" while live, "Games" plus "G1, G2, G3" when finished. `compact` shows Games only, with a visible
// "Game scores" action that opens the points. Colours come from tokens, so it follows [data-cm-surface="dark"].
import { computed, ref } from 'vue';

type Side = 0 | 1;

const props = withDefaults(defineProps<{
  /** The two sides' names, in display order. */
  sides: readonly [string, string];
  /** Game scores as [side 0, side 1] per game; while live the last entry is the game in play. */
  games: ReadonlyArray<readonly [number, number]>;
  serving?: Side;
  winner?: Side;
  size?: 'sm' | 'md' | 'lg';
  /** The match is in play: the last game is current and only its points show. */
  live?: boolean;
  /** Games won only, with a "Game scores" action. */
  compact?: boolean;
}>(), {
  serving: undefined,
  winner: undefined,
  size: 'md',
  live: false,
  compact: false,
});

const showPoints = ref(false);
const pointsVisible = computed(() => !props.compact || showPoints.value);

/** Finished games count toward "Games"; while live the current game does not. */
const decided = computed(() => (props.live ? props.games.slice(0, -1) : props.games));

/** The point columns: the current game while live, every game when finished. */
const pointColumns = computed(() => {
  if (!pointsVisible.value || props.games.length === 0) return [];
  if (props.live) {
    const n = props.games.length;
    return [{ label: `Game ${n} pts`, index: n - 1 }];
  }
  return props.games.map((_, i) => ({ label: `G${i + 1}`, index: i }));
});

const rows = computed(() => ([0, 1] as const).map((side) => {
  const gamesWon = decided.value.filter((g) => g[side] > g[1 - side]).length;
  const points = pointColumns.value.map((c) => ({
    key: c.index,
    value: props.games[c.index][side],
    won: !props.live && props.games[c.index][side] > props.games[c.index][1 - side],
  }));
  // Read as "Ana: Games 1, game 2 points 11" (live) or "Ana: Games 2, game 1 points 21, game 2 points 17".
  const label = [`${props.sides[side]}: Games ${gamesWon}`, ...points.map((p) => `game ${p.key + 1} points ${p.value}`)].join(', ');
  return { side, name: props.sides[side], gamesWon, points, label };
}));
</script>

<template>
  <div
    class="score-line"
    :class="`score-line--${size}`"
    data-testid="score-line"
  >
    <div
      role="table"
      :aria-label="`${sides[0]} versus ${sides[1]}`"
      class="score-line__table"
    >
      <div
        class="score-line__row score-line__row--head"
        role="row"
      >
        <span
          class="score-line__serve"
          role="columnheader"
          aria-label="Serve"
        />
        <span
          class="score-line__name"
          role="columnheader"
        >
          <span class="score-line__sr">Side</span>
        </span>
        <span
          class="score-line__label"
          role="columnheader"
          data-testid="score-line-label"
        >Games</span>
        <span
          v-for="col in pointColumns"
          :key="col.index"
          class="score-line__label"
          role="columnheader"
          data-testid="score-line-label"
        >{{ col.label }}</span>
      </div>
      <div
        v-for="row in rows"
        :key="row.side"
        class="score-line__row"
        :class="{ 'score-line__row--winner': winner === row.side }"
        role="row"
        :aria-label="row.label"
        :data-testid="`score-line-side-${row.side}`"
      >
        <span
          class="score-line__serve"
          :class="{ 'score-line__serve--on': serving === row.side }"
          role="cell"
          :aria-label="serving === row.side ? 'Serving' : undefined"
        />
        <span
          class="score-line__name"
          role="rowheader"
        >{{ row.name }}</span>
        <span
          class="score-line__games"
          role="cell"
          data-testid="score-line-games"
        >{{ row.gamesWon }}</span>
        <span
          v-for="p in row.points"
          :key="p.key"
          class="score-line__game"
          :class="{ 'score-line__game--won': p.won || live }"
          role="cell"
        >{{ p.value }}</span>
      </div>
    </div>
    <v-btn
      v-if="compact && games.length > 0"
      variant="text"
      size="small"
      class="score-line__toggle"
      :aria-expanded="showPoints ? 'true' : 'false'"
      data-testid="score-line-toggle"
      @click="showPoints = !showPoints"
    >
      {{ showPoints ? 'Hide game scores' : 'Game scores' }}
    </v-btn>
  </div>
</template>

<style scoped>
.score-line {
  display: grid;
  gap: var(--cm-space-1);
  color: var(--cm-ink);
  font-family: var(--cm-font-body);
}

.score-line__table {
  display: grid;
  gap: var(--cm-space-1);
}

.score-line__row {
  display: grid;
  grid-template-columns: 10px minmax(0, 1fr) 3.5em;
  grid-auto-columns: minmax(2.25em, auto);
  grid-auto-flow: column;
  align-items: center;
  gap: var(--cm-space-2);
}

.score-line__label {
  color: var(--cm-muted);
  font-size: var(--cm-text-meta);
  line-height: var(--cm-text-meta-lh);
  text-align: right;
  white-space: nowrap;
}

.score-line__sr {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
}

.score-line__name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.score-line__row--winner .score-line__name {
  font-weight: 700;
}

.score-line__games,
.score-line__game {
  font-family: var(--cm-font-display);
  font-weight: 800;
  text-align: right;
  font-variant-numeric: tabular-nums;
}

.score-line__game {
  color: var(--cm-muted);
}

.score-line__game--won {
  color: var(--cm-ink);
}

.score-line__serve {
  width: 8px;
  height: 8px;
  border-radius: var(--cm-radius-pill);
}

.score-line__serve--on {
  background-color: var(--cm-live);
}

.score-line__toggle {
  justify-self: start;
}

.score-line--sm { font-size: var(--cm-text-ui); line-height: var(--cm-text-ui-lh); }
.score-line--md { font-size: var(--cm-text-body); line-height: var(--cm-text-body-lh); }
.score-line--lg { font-size: var(--cm-text-title); line-height: var(--cm-text-title-lh); }
</style>
