<script setup lang="ts">
import { ref, computed, watch, nextTick, onUnmounted } from 'vue';
import { gsap } from 'gsap';
import { hasResults, hasSharedRank, rankRows } from '@/features/public/utils/standingsDisplay';
import type { PlayerStanding } from '@/types';

interface Props {
  standings: PlayerStanding[];
  /** Pool labels ('' for a division without pools) that still have matches to play: ranks are provisional. */
  provisional?: string[];
}

const props = withDefaults(defineProps<Props>(), { provisional: () => [] });

const search = ref('');
const tabRef = ref<HTMLElement | null>(null);
let ctx: ReturnType<typeof gsap.context> | null = null;

const filtered = computed(() => {
  const q = search.value.trim().toLowerCase();
  if (!q) return props.standings;
  return props.standings.filter((e) => e.name.toLowerCase().includes(q));
});

/** One table per pool, each under its own heading (#251). Categories without pools have one unlabelled table. */
const groups = computed(() => {
  const map = new Map<string, PlayerStanding[]>();
  for (const entry of filtered.value) {
    const key = entry.poolLabel ?? '';
    map.set(key, [...(map.get(key) ?? []), entry]);
  }
  return [...map.entries()].map(([label, rows]) => {
    const ranked = rankRows(rows);
    const inPlay = props.provisional.includes(label);
    return {
      label,
      ranked,
      inPlay,
      shared: hasSharedRank(ranked),
      // The top-row highlight only for an unshared, final first place (CP-024).
      topHighlight: !inPlay && ranked[0]?.rankLabel === '1',
    };
  });
});
const anyShared = computed(() => groups.value.some((g) => g.shared));
const showEmpty = computed(() => !hasResults(props.standings));

/** Gold, silver and bronze only once the table is final (CP-024); colours are decoration only. */
const medalClass = (rankLabel: string, inPlay: boolean): string | undefined => {
  if (inPlay) return undefined;
  return ({ '1': 's-col--gold', '2': 's-col--silver', '3': 's-col--bronze' } as Record<string, string>)[rankLabel.replace('=', '')];
};
const signed = (n: number): string => (n >= 0 ? `+${n}` : String(n));
const showPoolHeadings = computed(() => groups.value.some((g) => g.label !== ''));

function animateRows() {
  nextTick(() => {
    if (!tabRef.value) return;
    ctx?.revert();
    ctx = gsap.context(() => {
      const mm = gsap.matchMedia();
      mm.add({ reduce: '(prefers-reduced-motion: reduce)' }, (context) => {
        const { reduce } = (context as unknown as { conditions: { reduce: boolean } }).conditions;
        if (reduce) return;
        gsap.from('tbody .s-row', {
          x: -14, autoAlpha: 0,
          duration: 0.32,
          ease: 'power2.out',
          stagger: { each: 0.04, from: 'start' },
        });
      });
    }, tabRef.value);
  });
}

watch(() => props.standings, animateRows, { immediate: true });
watch(search, animateRows);
onUnmounted(() => { ctx?.revert(); });
</script>

<template>
  <div
    ref="tabRef"
    class="standings-tab"
  >
    <div
      v-if="showEmpty"
      class="standings-tab__empty"
      data-testid="standings-empty"
    >
      <v-icon
        size="32"
        color="grey"
      >
        mdi-podium
      </v-icon>
      <p>Standings appear after the first results.</p>
    </div>

    <template v-else>
      <!-- Search -->
      <div class="standings-search">
        <v-icon
          size="16"
          color="grey"
          class="standings-search__icon"
        >
          mdi-magnify
        </v-icon>
        <input
          v-model="search"
          class="standings-search__input"
          aria-label="Search standings"
          placeholder="Search player..."
          type="search"
        >
        <button
          v-if="search"
          class="standings-search__clear"
          aria-label="Clear search"
          @click="search = ''"
        >
          <v-icon size="14">
            mdi-close
          </v-icon>
        </button>
      </div>

      <div
        v-if="filtered.length === 0"
        class="standings-tab__empty"
      >
        <p>No players match "{{ search }}"</p>
      </div>

      <template
        v-for="group in groups"
        :key="group.label"
      >
        <h3
          v-if="showPoolHeadings"
          class="standings-pool-heading"
          data-testid="standings-pool-heading"
        >
          {{ group.label || 'Other' }}
          <span
            v-if="group.inPlay"
            class="standings-chip"
            data-testid="standings-in-play"
          >In play</span>
        </h3>
        <table
          class="standings-table"
          :aria-label="group.label ? `Standings, ${group.label}` : 'Standings'"
        >
          <thead>
            <tr class="s-row s-row--head">
              <th
                scope="col"
                aria-label="Rank"
                class="s-col s-col--rank"
              >
                #
              </th>
              <th
                scope="col"
                class="s-col s-col--name"
              >
                Participant
              </th>
              <th
                scope="col"
                aria-label="Played"
                class="s-col s-col--num s-col--desktop"
              >
                P
              </th>
              <th
                scope="col"
                aria-label="Wins and losses"
                class="s-col s-col--wl"
              >
                W–L
              </th>
              <th
                scope="col"
                aria-label="Games won and lost"
                class="s-col s-col--setwl s-col--desktop"
              >
                Games
              </th>
              <th
                scope="col"
                aria-label="Points for and against"
                class="s-col s-col--pts s-col--desktop"
              >
                PF/PA
              </th>
              <th
                scope="col"
                aria-label="Point difference"
                class="s-col s-col--diff"
              >
                +/−
              </th>
              <th
                scope="col"
                aria-label="Match points"
                class="s-col s-col--num s-col--desktop"
              >
                Pts
              </th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="(item, ri) in group.ranked"
              :key="`${group.label}-${item.row.rank}-${item.row.name}`"
              class="s-row"
              :class="{ 's-row--top': ri === 0 && group.topHighlight, 's-row--alt': ri % 2 === 1 }"
            >
              <td
                class="s-col s-col--rank"
                :class="medalClass(item.rankLabel, group.inPlay)"
              >
                {{ item.rankLabel }}
              </td>
              <td class="s-col s-col--name s-col--name-val">
                {{ item.row.name }}
              </td>
              <td class="s-col s-col--num s-col--val s-col--desktop">
                {{ item.row.wins + item.row.losses }}
              </td>
              <td class="s-col s-col--wl s-col--val">
                <span class="s-wl-w">{{ item.row.wins }}</span>
                <span class="s-wl-sep">–</span>
                <span class="s-wl-l">{{ item.row.losses }}</span>
              </td>
              <td class="s-col s-col--setwl s-col--val s-col--desktop">
                <span class="s-wl-w">{{ item.row.setWins }}</span>
                <span class="s-wl-sep">/</span>
                <span class="s-wl-l">{{ item.row.setLosses }}</span>
              </td>
              <td class="s-col s-col--pts s-col--val s-col--desktop">
                {{ item.row.ptsFor }}/{{ item.row.ptsAgainst }}
              </td>
              <td
                class="s-col s-col--diff s-col--val"
                :class="item.row.pointsDiff >= 0 ? 's-pos' : 's-neg'"
              >
                {{ signed(item.row.pointsDiff) }}
              </td>
              <td class="s-col s-col--num s-col--val s-col--desktop">
                {{ item.row.mp }}
              </td>
            </tr>
          </tbody>
        </table>
      </template>

      <p
        class="standings-footnote"
        data-testid="standings-footnote"
      >
        Pts: 2 for a win, 1 for a loss played.
        <template v-if="anyShared">
          <br>= Level on all tie-breaks.
        </template>
      </p>
    </template>
  </div>
</template>

<style scoped>
.standings-tab {
  background: transparent;
  min-height: 200px;
  padding: 12px 8px;
}
.standings-tab__empty {
  text-align: center;
  padding: 40px 16px;
  color: rgba(255,255,255,0.7);
  font-size: 13px;
}

.standings-search {
  display: flex;
  align-items: center;
  gap: 8px;
  background: #1e293b;
  border: 1px solid rgba(255,255,255,0.07);
  border-radius: 10px;
  padding: 0 10px;
  margin-bottom: 10px;
  min-height: 48px;
  transition: border-color 0.15s;
}
.standings-search:focus-within {
  border-color: #3b82f6;
  box-shadow: 0 0 0 2px rgba(59,130,246,0.6);
}
.standings-search__icon { flex-shrink: 0; }
.standings-search__input {
  flex: 1;
  background: transparent;
  border: none;
  outline: none;
  color: #e6edf3;
  font-size: 16px; /* ≥16px prevents iOS auto-zoom on focus */
  min-width: 0;
  padding: 0;
}
.standings-search__input::placeholder { color: rgba(255,255,255,0.7); }
.standings-search__clear {
  background: none;
  border: none;
  padding: 0 4px;
  min-width: 44px;
  min-height: 44px;
  cursor: pointer;
  color: rgba(255,255,255,0.7);
  display: flex;
  align-items: center;
  justify-content: center;
  touch-action: manipulation;
  border-radius: 6px;
}
.standings-search__clear:focus-visible {
  outline: 2px solid #3b82f6;
  outline-offset: 1px;
}

.standings-pool-heading {
  margin: 16px 0 8px;
  font-size: 0.9rem;
  font-weight: 700;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: rgba(255, 255, 255, 0.82);
}

.standings-chip {
  display: inline-block;
  margin-left: 8px;
  padding: 1px 8px;
  border-radius: 10px;
  border: 1px solid rgba(245, 158, 11, 0.6);
  color: #fcd34d;
  font-size: 11px;
  letter-spacing: 0.02em;
  text-transform: none;
  vertical-align: middle;
}

.standings-table {
  width: 100%;
  border-collapse: separate;
  border-spacing: 0 2px;
  table-layout: auto;
}

.s-row td {
  padding: 10px 6px;
  background: #161b22;
  height: 44px;
}
.s-row td:first-child { border-radius: 6px 0 0 6px; padding-left: 8px; }
.s-row td:last-child { border-radius: 0 6px 6px 0; padding-right: 8px; }
.s-row--head th {
  padding: 4px 6px 6px;
  font-size: 10px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.6px;
  color: rgba(255,255,255,0.7);
  text-align: right;
  white-space: nowrap;
}
.s-row--head .s-col--rank,
.s-row--head .s-col--name { text-align: left; }
.s-row--alt td {
  background: #172033;
}
.s-row--top td {
  background: rgba(240,192,64,0.07);
}

/* Columns */
.s-col { font-size: 12px; color: rgba(255,255,255,0.7); text-align: right; white-space: nowrap; }
.s-col--rank { width: 32px; text-align: left; font-family: 'Barlow Condensed', 'Inter', sans-serif; font-size: 14px; font-weight: 700; color: rgba(255,255,255,0.7); font-variant-numeric: tabular-nums; }
.s-col--gold  { color: #f0c040; }
.s-col--silver { color: #b0bec5; }
.s-col--bronze { color: #cd7f32; }
.s-col--name  { text-align: left; width: 100%; }
.s-col--name-val {
  font-size: 12px;
  color: #e6edf3;
  font-weight: 500;
  max-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.s-col--val { font-family: 'Barlow Condensed', 'Inter', sans-serif; font-size: 15px; color: rgba(255,255,255,0.75); font-variant-numeric: tabular-nums; }

/* W–L inline */
.s-col--wl, .s-col--setwl {
  text-align: right;
}
.s-wl-w { color: #4caf50; font-weight: 600; }
.s-wl-l { color: #ef5350; font-weight: 600; }
.s-wl-sep { color: rgba(255,255,255,0.7); font-size: 10px; margin: 0 2px; }

/* Pts diff */
.s-pos { color: #4caf50; font-weight: 600; }
.s-neg { color: #ef5350; font-weight: 600; }

.standings-footnote {
  margin: 10px 4px 0;
  font-size: 11px;
  color: rgba(255,255,255,0.7);
}

/* Extra columns: hidden on mobile, shown from 540px. Must stay last (same specificity as .s-col--setwl). */
.s-col--desktop { display: none; }
@media (min-width: 540px) {
  .s-col--desktop { display: table-cell; }
}

/* reduced-motion handled by gsap.matchMedia() in script */
</style>
