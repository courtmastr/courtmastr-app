<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { gsap } from 'gsap';
import { isInPlay, poolRows, rankRows } from '@/features/public/utils/standingsDisplay';
import { formatMatchTime } from '@/utils/dateTime';
import type { PlayerStanding, PoolSnapshot } from '@/types';

interface Props {
  pools: PoolSnapshot[];
  /** The division's ranked rows from the snapshot: the same order the Standings tab shows (design review item 9). */
  standings?: PlayerStanding[];
}

const props = withDefaults(defineProps<Props>(), { standings: () => [] });

const tabRef = ref<HTMLElement | null>(null);
let ctx: ReturnType<typeof gsap.context> | null = null;

onMounted(() => {
  if (!tabRef.value) return;
  ctx = gsap.context(() => {
    const mm = gsap.matchMedia();
    mm.add({ reduce: '(prefers-reduced-motion: reduce)' }, (context) => {
      const { reduce } = (context as unknown as { conditions: { reduce: boolean } }).conditions;
      if (reduce) return;
      // Pool cards stagger up
      gsap.from('.pool-card', {
        y: 24, autoAlpha: 0, scale: 0.97,
        duration: 0.45,
        ease: 'back.out(1.4)',
        stagger: { each: 0.1, from: 'start' },
      });
    });
  }, tabRef.value);
});

onUnmounted(() => { ctx?.revert(); });

// One accent colour per pool, cycling through a palette
const POOL_COLORS = [
  { accent: '#3b82f6', glow: 'rgba(59,130,246,0.15)', text: '#93c5fd' },   // blue
  { accent: '#8b5cf6', glow: 'rgba(139,92,246,0.15)',  text: '#c4b5fd' },   // violet
  { accent: '#10b981', glow: 'rgba(16,185,129,0.15)',  text: '#6ee7b7' },   // emerald
  { accent: '#f59e0b', glow: 'rgba(245,158,11,0.15)',  text: '#fcd34d' },   // amber
  { accent: '#ef4444', glow: 'rgba(239,68,68,0.15)',   text: '#fca5a5' },   // red
  { accent: '#06b6d4', glow: 'rgba(6,182,212,0.15)',   text: '#67e8f9' },   // cyan
];

// The pool tables read the snapshot's ranked rows; this tab never sorts on its own (one ranking rule, #285).
const poolsWithMeta = computed(() =>
  props.pools.map((pool, i) => {
    const inPlay = isInPlay(pool.matches);
    const ranked = rankRows(poolRows(props.standings, pool.label));
    return {
      ...pool,
      color: POOL_COLORS[i % POOL_COLORS.length],
      standings: ranked,
      inPlay,
      topHighlight: !inPlay && ranked[0]?.rankLabel === '1',
      upcoming: pool.matches.filter((m) => m.status === 'upcoming'),
    };
  })
);
</script>

<template>
  <div
    ref="tabRef"
    class="pools-tab"
  >
    <div
      v-if="pools.length === 0"
      class="pools-tab__empty"
    >
      <v-icon
        size="32"
        color="grey"
      >
        mdi-account-group
      </v-icon>
      <p>No pool data available</p>
    </div>

    <div
      v-for="(pool, pi) in poolsWithMeta"
      :key="pool.label"
      class="pool-card"
      :style="{ '--accent': pool.color.accent, '--glow': pool.color.glow, '--text': pool.color.text, '--delay': `${pi * 60}ms` }"
    >
      <!-- Coloured top bar -->
      <div class="pool-card__bar" />

      <!-- Header -->
      <div class="pool-card__header">
        <div class="pool-card__title-row">
          <span class="pool-card__dot" />
          <span class="pool-card__name">{{ pool.label }}</span>
          <span
            v-if="pool.inPlay"
            class="pool-card__chip"
            data-testid="pool-in-play"
          >In play</span>
        </div>
        <span class="pool-card__meta">{{ pool.standings.length }} teams · {{ pool.matches.length }} matches</span>
      </div>

      <!-- Standings -->
      <table
        v-if="pool.standings.length"
        class="pool-standings"
        :aria-label="`${pool.label} standings`"
      >
        <thead>
          <tr class="pool-standings__head">
            <th
              scope="col"
              class="col-r"
              aria-label="Rank"
            >
              #
            </th>
            <th
              scope="col"
              class="col-n"
            >
              Team
            </th>
            <th
              scope="col"
              class="col-s"
              aria-label="Wins"
            >
              W
            </th>
            <th
              scope="col"
              class="col-s"
              aria-label="Losses"
            >
              L
            </th>
            <th
              scope="col"
              class="col-s"
              aria-label="Point difference"
            >
              +/−
            </th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="(s, i) in pool.standings"
            :key="s.row.name"
            class="pool-standings__row"
            :class="{ 'pool-standings__row--leader': i === 0 && pool.topHighlight }"
          >
            <td
              class="col-r col-r--val"
              :class="{ 'col-r--leader': i === 0 && pool.topHighlight }"
            >
              {{ s.rankLabel }}
            </td>
            <td class="col-n col-n--val">
              {{ s.row.name }}
            </td>
            <td class="col-s col-s--w">
              {{ s.row.wins }}
            </td>
            <td class="col-s col-s--l">
              {{ s.row.losses }}
            </td>
            <td
              class="col-s"
              :class="s.row.pointsDiff >= 0 ? 'col-s--pos' : 'col-s--neg'"
            >
              {{ s.row.pointsDiff >= 0 ? `+${s.row.pointsDiff}` : s.row.pointsDiff }}
            </td>
          </tr>
        </tbody>
      </table>

      <!-- Upcoming -->
      <div
        v-if="pool.upcoming.length"
        class="pool-upcoming"
      >
        <div class="pool-upcoming__label">
          <v-icon
            size="10"
            class="mr-1"
          >
            mdi-clock-outline
          </v-icon>Upcoming
        </div>
        <div
          v-for="m in pool.upcoming"
          :key="m.id"
          class="pool-upcoming__row"
        >
          <time
            v-if="m.time"
            :datetime="m.time"
            class="pool-upcoming__time"
          >{{ formatMatchTime(m.time) }}</time>
          <span
            v-else
            class="pool-upcoming__time"
          >—</span>
          <span class="pool-upcoming__vs">
            {{ m.player1 }}<em> vs </em>{{ m.player2 }}
          </span>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.pools-tab {
  padding: 12px;
  background: transparent;
  min-height: 200px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.pools-tab__empty {
  text-align: center;
  padding: 40px 16px;
  color: rgba(255,255,255,0.7);
  font-size: 13px;
}

/* ── Pool card ─────────────────────────── */
.pool-card {
  background: #1e293b;
  border-radius: 12px;
  overflow: hidden;
  border: 1px solid rgba(255,255,255,0.06);
  transition: border-color 0.2s;
}
.pool-card:hover {
  border-color: var(--accent);
}

/* Coloured top bar */
.pool-card__bar {
  height: 3px;
  background: var(--accent);
  opacity: 0.9;
}

/* Header */
.pool-card__header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 10px 14px 6px;
}
.pool-card__title-row {
  display: flex;
  align-items: center;
  gap: 7px;
}
.pool-card__dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--accent);
  flex-shrink: 0;
}
.pool-card__name {
  font-family: 'Barlow Condensed', 'Inter', sans-serif;
  font-size: 17px;
  font-weight: 800;
  color: var(--text);
  letter-spacing: 0.4px;
}
.pool-card__meta {
  font-size: 10px;
  color: rgba(255,255,255,0.7);
}

/* ── Standings ─────────────────────────── */
.pool-card__chip {
  padding: 1px 8px;
  border-radius: 10px;
  border: 1px solid rgba(245, 158, 11, 0.6);
  color: #fcd34d;
  font-size: 10px;
  font-weight: 600;
}
.pool-standings {
  width: calc(100% - 12px);
  margin: 4px 6px 6px;
  border-collapse: separate;
  border-spacing: 0 1px;
}
.pool-standings__head th {
  padding: 2px 8px 4px;
  font-size: 10px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.7px;
  color: rgba(255,255,255,0.7);
}
.pool-standings__row td {
  padding: 5px 8px;
  transition: background 0.15s;
}
.pool-standings__row td:first-child { border-radius: 6px 0 0 6px; }
.pool-standings__row td:last-child { border-radius: 0 6px 6px 0; }
.pool-standings__row:hover td {
  background: rgba(255,255,255,0.04);
}
.pool-standings__row--leader td {
  background: var(--glow);
}

/* Columns */
.col-r { width: 34px; font-size: 11px; color: rgba(255,255,255,0.7); text-align: center; font-variant-numeric: tabular-nums; }
.col-r--val { font-family: 'Barlow Condensed', 'Inter', sans-serif; font-size: 14px; font-weight: 700; }
.col-r--leader { color: var(--text); }
.col-n { width: 100%; font-size: 10px; color: rgba(255,255,255,0.7); text-align: left; }
.col-n--val {
  font-size: 12px;
  font-weight: 500;
  color: rgba(255,255,255,0.75);
  max-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.pool-standings__row--leader .col-n--val {
  color: #e6edf3;
  font-weight: 700;
}
.col-s { min-width: 30px; font-size: 10px; color: rgba(255,255,255,0.7); text-align: right; font-variant-numeric: tabular-nums; }
.col-s--w  { font-family: 'Barlow Condensed', 'Inter', sans-serif; font-size: 15px; color: #4ade80; font-weight: 700; text-align: right; }
.col-s--l  { font-family: 'Barlow Condensed', 'Inter', sans-serif; font-size: 15px; color: #fca5a5; font-weight: 700; text-align: right; }
.col-s--pos { font-family: 'Barlow Condensed', 'Inter', sans-serif; font-size: 15px; color: #4ade80; font-weight: 600; text-align: right; }
.col-s--neg { font-family: 'Barlow Condensed', 'Inter', sans-serif; font-size: 15px; color: #f87171; font-weight: 600; text-align: right; }

/* ── Upcoming ──────────────────────────── */
.pool-upcoming {
  border-top: 1px solid rgba(255,255,255,0.05);
  padding: 6px 0 8px;
}
.pool-upcoming__label {
  font-size: 10px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.7px;
  color: rgba(255,255,255,0.7);
  padding: 0 14px 4px;
  display: flex;
  align-items: center;
}
.pool-upcoming__row {
  display: flex;
  gap: 6px;
  align-items: baseline;
  padding: 4px 14px;
  flex-wrap: wrap;
}
.pool-upcoming__time {
  font-size: 10px;
  color: rgba(255,255,255,0.7);
  white-space: nowrap;
  flex-shrink: 0;
}
.pool-upcoming__vs {
  font-size: 12px;
  color: rgba(255,255,255,0.7);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  flex: 1;
  min-width: 0;
}
.pool-upcoming__vs em {
  font-style: normal;
  color: rgba(255,255,255,0.7);
  font-size: 10px;
}

/* reduced-motion handled by gsap.matchMedia() in script */
</style>
