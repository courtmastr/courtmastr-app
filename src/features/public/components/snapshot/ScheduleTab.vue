<script setup lang="ts">
import { ref, computed, watch, nextTick, onUnmounted } from 'vue';
import { gsap } from 'gsap';
import MatchScoreRows from '@/features/public/components/snapshot/MatchScoreRows.vue';
import { finalLabel, matchAriaLabel } from '@/features/public/utils/publicMatch';
import { formatMatchDay, formatMatchTime, localDayKey } from '@/utils/dateTime';
import type { MatchSnapshot } from '@/types';

interface Props {
  matches: MatchSnapshot[];
  /** The tournament is taking entries: an empty schedule says when times come (design review item 16). */
  registrationOpen?: boolean;
}

const props = withDefaults(defineProps<Props>(), { registrationOpen: false });

const search = ref('');
const tabRef = ref<HTMLElement | null>(null);
let ctx: ReturnType<typeof gsap.context> | null = null;

function animateCards() {
  nextTick(() => {
    if (!tabRef.value) return;
    ctx?.revert();
    ctx = gsap.context(() => {
      const mm = gsap.matchMedia();
      mm.add({ reduce: '(prefers-reduced-motion: reduce)' }, (context) => {
        const { reduce } = (context as unknown as { conditions: { reduce: boolean } }).conditions;
        if (reduce) return;
        gsap.from('.match-card', {
          y: 20, autoAlpha: 0, scale: 0.97,
          duration: 0.38,
          ease: 'back.out(1.4)',
          stagger: { each: 0.05, from: 'start' },
        });
      });
    }, tabRef.value);
  });
}

watch(() => props.matches, animateCards, { immediate: true });
watch(search, animateCards);
onUnmounted(() => { ctx?.revert(); });

const filtered = computed(() => {
  const q = search.value.trim().toLowerCase();
  if (!q) return props.matches;
  return props.matches.filter(
    (m) =>
      m.player1?.toLowerCase().includes(q) ||
      m.player2?.toLowerCase().includes(q) ||
      m.round?.toLowerCase().includes(q) ||
      m.poolLabel?.toLowerCase().includes(q)
  );
});

// Matches without a planned time group by status, not under "Unscheduled" (#250).
const STATUS_GROUPS: Record<MatchSnapshot['status'], string> = {
  in_progress: 'Live',
  upcoming: 'Up next',
  completed: 'Completed',
};
const STATUS_GROUP_ORDER = ['Live', 'Up next', 'Completed'];

// Group by the viewer's local day ("Sat 28 Nov", rule R1); then the status groups, in order
const groupedByDate = computed((): [string, MatchSnapshot[]][] => {
  const dated = new Map<string, { label: string; matches: MatchSnapshot[] }>();
  const byStatus = new Map<string, MatchSnapshot[]>();
  for (const m of filtered.value) {
    const day = localDayKey(m.time);
    if (day) {
      const group = dated.get(day) ?? { label: formatMatchDay(m.time), matches: [] };
      group.matches.push(m);
      dated.set(day, group);
      continue;
    }
    const key = STATUS_GROUPS[m.status] ?? 'Up next';
    byStatus.set(key, [...(byStatus.get(key) ?? []), m]);
  }
  const days = [...dated.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, g]): [string, MatchSnapshot[]] => [g.label, [...g.matches].sort((a, b) => (a.time ?? '').localeCompare(b.time ?? ''))]);
  const statusEntries = STATUS_GROUP_ORDER.filter((k) => byStatus.has(k)).map((k): [string, MatchSnapshot[]] => [k, byStatus.get(k)!]);
  return [...days, ...statusEntries];
});

/**
 * The card's top line after the time: the court while live, then one scope (the pool, else the round). Nothing
 * else (design review item 7, the `/distill` note).
 */
const metaParts = (m: MatchSnapshot): string[] => {
  const parts: string[] = [];
  if (m.status === 'in_progress' && m.court) parts.push(m.court);
  const scope = m.poolLabel ?? m.round;
  if (scope && !m.isTbd) parts.push(scope);
  return parts;
};
</script>

<template>
  <div
    ref="tabRef"
    class="schedule-tab"
  >
    <!-- Search -->
    <div class="schedule-search">
      <v-icon
        size="16"
        class="schedule-search__icon"
      >
        mdi-magnify
      </v-icon>
      <input
        v-model="search"
        class="schedule-search__input"
        aria-label="Search schedule"
        placeholder="Search player, round, pool…"
        type="search"
      >
      <button
        v-if="search"
        class="schedule-search__clear"
        aria-label="Clear search"
        @click="search = ''"
      >
        <v-icon size="14">
          mdi-close
        </v-icon>
      </button>
    </div>

    <!-- Empty -->
    <div
      v-if="matches.length === 0 && registrationOpen"
      class="schedule-empty"
      data-testid="schedule-empty-registration"
    >
      <v-icon
        size="40"
        color="grey"
      >
        mdi-calendar-clock
      </v-icon>
      <p class="schedule-empty__title">
        Draw and schedule come later
      </p>
      <p>Times are published after registration closes.</p>
    </div>
    <div
      v-else-if="matches.length === 0"
      class="schedule-empty"
    >
      <v-icon
        size="40"
        color="grey"
      >
        mdi-calendar-blank-outline
      </v-icon>
      <p>No schedule published yet</p>
    </div>
    <div
      v-else-if="filtered.length === 0"
      class="schedule-empty"
    >
      <v-icon
        size="32"
        color="grey"
      >
        mdi-account-search
      </v-icon>
      <p>No matches found for "{{ search }}"</p>
    </div>

    <!-- Date groups -->
    <section
      v-for="[date, dayMatches] in groupedByDate"
      :key="date"
      class="schedule-day"
    >
      <!-- Day header -->
      <div class="schedule-day__header">
        <h3
          class="schedule-day__date"
          data-testid="schedule-day-header"
        >
          {{ date }}
        </h3>
        <span class="schedule-day__count">{{ dayMatches.length }} match{{ dayMatches.length !== 1 ? 'es' : '' }}</span>
      </div>

      <!-- Match cards: one column on a phone, two from md -->
      <v-row dense>
        <v-col
          v-for="(match, mi) in dayMatches"
          :key="match.id"
          cols="12"
          md="6"
        >
          <article
            class="match-card"
            :class="{
              'match-card--live': match.status === 'in_progress',
              'match-card--done': match.status === 'completed',
              'match-card--tbd': match.isTbd,
            }"
            :style="{ '--mi': mi }"
            :aria-label="matchAriaLabel(match)"
            data-testid="schedule-match-card"
          >
            <div class="match-card__inner">
              <!-- Top line: time, court (live only), pool or round; then one status chip -->
              <div class="match-card__meta">
                <span class="match-card__line">
                  <time
                    v-if="match.time"
                    :datetime="match.time"
                    class="match-card__time"
                  >{{ formatMatchTime(match.time) }}</time>
                  <template
                    v-for="(part, pi) in metaParts(match)"
                    :key="pi"
                  >{{ pi > 0 || match.time ? ' · ' : '' }}{{ part }}</template>
                </span>
                <span
                  v-if="match.status === 'in_progress'"
                  class="status-pill status-pill--live"
                >
                  <span class="live-dot" />LIVE
                </span>
                <span
                  v-else-if="match.status === 'completed'"
                  class="status-pill status-pill--done"
                >{{ finalLabel(match.score) }}</span>
              </div>

              <!-- Players -->
              <div
                v-if="match.isTbd"
                class="match-card__tbd-block"
              >
                <span class="match-card__tbd-title">{{ match.round ?? 'Match' }}</span>
                <span class="match-card__tbd-sub">To be decided</span>
              </div>
              <MatchScoreRows
                v-else
                :match="match"
              />
            </div>
          </article>
        </v-col>
      </v-row>
    </section>
  </div>
</template>

<style scoped>
/* ── Container ───────────────────────────────────────── */
.schedule-tab {
  padding: 10px 10px 24px;
  background: transparent;
  min-height: 300px;
}

/* ── Search bar ──────────────────────────────────────── */
.schedule-search {
  display: flex;
  align-items: center;
  gap: 8px;
  background: #1e293b;
  border: 1px solid rgba(255,255,255,0.08);
  border-radius: 10px;
  padding: 0 12px;
  margin-bottom: 14px;
  min-height: 48px;
  transition: border-color 0.15s;
}
.schedule-search:focus-within {
  border-color: #3b82f6;
  box-shadow: 0 0 0 2px rgba(59,130,246,0.6);
}
.schedule-search__icon { color: rgba(255,255,255,0.7); flex-shrink: 0; }
.schedule-search__input {
  flex: 1;
  background: transparent;
  border: none;
  outline: none;
  color: #e6edf3;
  font-size: 16px; /* ≥16px prevents iOS auto-zoom on focus */
  min-width: 0;
  padding: 0;
}
.schedule-search__input::placeholder { color: rgba(255,255,255,0.7); }
.schedule-search__clear {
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
.schedule-search__clear:focus-visible {
  outline: 2px solid #3b82f6;
  outline-offset: 1px;
}

/* ── Empty state ─────────────────────────────────────── */
.schedule-empty {
  text-align: center;
  padding: 48px 16px;
  color: rgba(255,255,255,0.7);
  font-size: 13px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
}

/* ── Day group ───────────────────────────────────────── */
.schedule-day { margin-bottom: 16px; }

.schedule-day__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 4px 6px;
  border-bottom: 1px solid rgba(255,255,255,0.07);
  margin-bottom: 8px;
}
.schedule-day__date {
  margin: 0;
  font-family: 'Barlow Condensed', 'Inter', sans-serif;
  font-size: 14px;
  font-weight: 700;
  letter-spacing: 0.04em;
  color: #93c5fd;
}
.schedule-day__count {
  font-size: 10px;
  color: rgba(255,255,255,0.7);
}

/* ── Match card ──────────────────────────────────────── */
.match-card {
  display: flex;
  max-width: 720px;
  height: 100%;
  border-radius: 10px;
  overflow: hidden;
  background: #1e293b;
  border: 1px solid rgba(255,255,255,0.06);
  transition: border-color 0.15s, transform 0.15s;
}
.match-card:hover {
  border-color: rgba(255,255,255,0.14);
  transform: translateY(-1px);
}

.match-card--live {
  border-color: rgba(255,152,0,0.45);
  background: linear-gradient(135deg, rgba(255,152,0,0.06) 0%, #1a160d 40%);
}
.match-card--done {
  opacity: 0.9;
}
.match-card--tbd {
  background: #16130a;
  border: 1.5px dashed rgba(245,158,11,0.5);
}

.match-card__inner {
  flex: 1;
  padding: 10px 12px 8px;
}

/* ── Meta row ────────────────────────────────────────── */
.match-card__meta {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 7px;
  flex-wrap: wrap;
}
.match-card__line {
  flex: 1;
  min-width: 0;
  font-size: 11px;
  color: rgba(255,255,255,0.7);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.match-card__time {
  font-variant-numeric: tabular-nums;
}
.schedule-empty__title {
  font-size: 15px;
  font-weight: 700;
  color: #e6edf3;
}

/* Status pills */
.status-pill {
  font-size: 9px;
  font-weight: 800;
  letter-spacing: 0.8px;
  padding: 2px 8px;
  border-radius: 10px;
  display: flex;
  align-items: center;
  margin-left: auto;
}
.status-pill--live {
  background: rgba(255,152,0,0.2);
  color: #ff9800;
  border: 1px solid rgba(255,152,0,0.4);
}
.status-pill--done {
  background: rgba(76,175,80,0.15);
  color: #81c784;
  border: 1px solid rgba(76,175,80,0.3);
}

/* Live pulsing dot */
.live-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #ff9800;
  margin-right: 5px;
  animation: pulse 1.2s infinite;
}
@keyframes pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50%       { opacity: 0.4; transform: scale(0.7); }
}


/* ── TBD block ───────────────────────────────────────── */
.match-card__tbd-block {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
  margin-bottom: 2px;
}
.match-card__tbd-title {
  font-size: 13px;
  font-weight: 800;
  color: #f59e0b;
  letter-spacing: 0.3px;
}
.match-card__tbd-sub {
  font-size: 10px;
  color: rgba(245,158,11,0.8);
  margin-left: 2px;
}
</style>
