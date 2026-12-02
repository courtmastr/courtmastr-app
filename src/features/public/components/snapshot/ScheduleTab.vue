<script setup lang="ts">
import { ref, computed, watch, nextTick, onUnmounted } from 'vue';
import { gsap } from 'gsap';
import ScoreLine from '@/components/common/ScoreLine.vue';
import MatchScoreRows from '@/features/public/components/snapshot/MatchScoreRows.vue';
import { finalLabel, matchAriaLabel, scoreGames, sideName } from '@/features/public/utils/publicMatch';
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
// Inside a day the live matches come first, then the day in time order (redesign PR 6).
const STATUS_RANK: Record<MatchSnapshot['status'], number> = { in_progress: 0, upcoming: 1, completed: 2 };
const byLiveThenTime = (a: MatchSnapshot, b: MatchSnapshot): number =>
  (STATUS_RANK[a.status] - STATUS_RANK[b.status]) || (a.time ?? '').localeCompare(b.time ?? '');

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
  const days = [...dated.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, g]): [string, MatchSnapshot[]] => [g.label, [...g.matches].sort(byLiveThenTime)]);
  const statusEntries = STATUS_GROUP_ORDER.filter((k) => byStatus.has(k)).map((k): [string, MatchSnapshot[]] => [k, byStatus.get(k)!]);
  return [...days, ...statusEntries];
});

/**
 * The card's top line: the court while live, then one scope (the pool, else the round). Nothing else (design
 * review item 7, the `/distill` note). The time leads the line, except on an upcoming match, where time and court
 * sit on the right instead (redesign PR 6).
 */
const metaParts = (m: MatchSnapshot): string[] => {
  const parts: string[] = [];
  if (m.status === 'in_progress' && m.court) parts.push(m.court);
  const scope = m.poolLabel ?? m.round;
  if (scope && !m.isTbd) parts.push(scope);
  return parts;
};

const showsWhen = (m: MatchSnapshot): boolean => m.status === 'upcoming' && Boolean(m.time || m.court);

const liveSides = (m: MatchSnapshot): [string, string] => [sideName(m.player1), sideName(m.player2)];

/** The server dot: ScoreLine counts sides from 0; unknown leaves the dot off. */
const servingOf = (m: MatchSnapshot): 0 | 1 | undefined =>
  m.servingSide === 'participant1' ? 0 : m.servingSide === 'participant2' ? 1 : undefined;

/** The games so far; a live match with no points yet shows 0-0 in game 1. */
const liveGames = (m: MatchSnapshot): [number, number][] => {
  const games = scoreGames(m.score);
  return games.length > 0 ? games : [[0, 0]];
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
              <!-- Top line: time, court (live only), pool or round; then one status chip, or time and court -->
              <div class="match-card__meta">
                <span class="match-card__line">
                  <time
                    v-if="match.time && !showsWhen(match)"
                    :datetime="match.time"
                    class="match-card__time"
                  >{{ formatMatchTime(match.time) }}</time>
                  <template
                    v-for="(part, pi) in metaParts(match)"
                    :key="pi"
                  >{{ pi > 0 || (match.time && !showsWhen(match)) ? ' · ' : '' }}{{ part }}</template>
                </span>
                <span
                  v-if="showsWhen(match)"
                  class="match-card__when"
                  data-testid="schedule-match-when"
                >
                  <time
                    v-if="match.time"
                    :datetime="match.time"
                    class="match-card__time"
                  >{{ formatMatchTime(match.time) }}</time>
                  <span v-if="match.court">{{ match.time ? ' · ' : '' }}{{ match.court }}</span>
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
              <ScoreLine
                v-else-if="match.status === 'in_progress'"
                :sides="liveSides(match)"
                :games="liveGames(match)"
                :serving="servingOf(match)"
                live
                size="sm"
              />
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
  background: var(--cm-surface);
  border: 1px solid var(--cm-line);
  border-radius: 10px;
  padding: 0 12px;
  margin-bottom: 14px;
  min-height: 48px;
  transition: border-color 0.15s;
}
.schedule-search:focus-within {
  border-color: var(--cm-primary);
  box-shadow: 0 0 0 2px var(--cm-primary);
}
.schedule-search__icon { color: var(--cm-muted); flex-shrink: 0; }
.schedule-search__input {
  flex: 1;
  background: transparent;
  border: none;
  outline: none;
  color: var(--cm-ink);
  font-size: 16px; /* ≥16px prevents iOS auto-zoom on focus */
  min-width: 0;
  padding: 0;
}
.schedule-search__input::placeholder { color: var(--cm-muted); }
.schedule-search__clear {
  background: none;
  border: none;
  padding: 0 4px;
  min-width: 44px;
  min-height: 44px;
  cursor: pointer;
  color: var(--cm-muted);
  display: flex;
  align-items: center;
  justify-content: center;
  touch-action: manipulation;
  border-radius: 6px;
}
.schedule-search__clear:focus-visible {
  outline: 2px solid var(--cm-primary);
  outline-offset: 1px;
}

/* ── Empty state ─────────────────────────────────────── */
.schedule-empty {
  text-align: center;
  padding: 48px 16px;
  color: var(--cm-muted);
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
  border-bottom: 1px solid var(--cm-line);
  margin-bottom: 8px;
}
.schedule-day__date {
  margin: 0;
  font-family: var(--cm-font-display);
  font-size: 14px;
  font-weight: 700;
  letter-spacing: 0.04em;
  color: var(--cm-primary);
}
.schedule-day__count {
  font-size: 10px;
  color: var(--cm-muted);
}

/* ── Match card ──────────────────────────────────────── */
.match-card {
  display: flex;
  max-width: 720px;
  height: 100%;
  border-radius: 10px;
  overflow: hidden;
  background: var(--cm-surface);
  border: 1px solid var(--cm-line);
  transition: border-color 0.15s, transform 0.15s;
}
.match-card:hover {
  border-color: var(--cm-line);
  transform: translateY(-1px);
}

.match-card--live {
  border-color: var(--cm-ready);
  background: var(--cm-ready-tint);
}
.match-card--done {
  opacity: 0.9;
}
.match-card--tbd {
  background: var(--cm-bg);
  border: 1.5px dashed var(--cm-ready);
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
  color: var(--cm-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.match-card__time {
  font-variant-numeric: tabular-nums;
}
.match-card__when {
  margin-left: auto;
  font-size: var(--cm-text-ui);
  font-weight: 700;
  color: var(--cm-ink);
  white-space: nowrap;
}
.schedule-empty__title {
  font-size: 15px;
  font-weight: 700;
  color: var(--cm-ink);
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
  background: var(--cm-ready-tint);
  color: var(--cm-ready);
  border: 1px solid var(--cm-ready);
}
.status-pill--done {
  background: var(--cm-live-tint);
  color: var(--cm-live);
  border: 1px solid var(--cm-live);
}

/* Live pulsing dot */
.live-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--cm-ready);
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
  color: var(--cm-ready);
  letter-spacing: 0.3px;
}
.match-card__tbd-sub {
  font-size: 10px;
  color: var(--cm-ready);
  margin-left: 2px;
}
</style>
