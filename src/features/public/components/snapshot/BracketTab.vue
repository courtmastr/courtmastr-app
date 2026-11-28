<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import MatchScoreRows from '@/features/public/components/snapshot/MatchScoreRows.vue';
import { bracketSlotLabels, inPairs, treeRounds } from '@/features/public/utils/bracketRounds';
import { finalLabel, matchAriaLabel } from '@/features/public/utils/publicMatch';
import { formatMatchTime } from '@/utils/dateTime';
import type { BracketSnapshot, MatchSnapshot } from '@/types';

// The public bracket as a tree inside the public page (design review item 8): one column per round with 1px
// connectors at desktop; one round at a time with a round picker on a phone. Pure CSS, no bracket library.
interface Props {
  bracket?: BracketSnapshot;
  /** The division plays pools first: an empty bracket means the knockout draw is not made yet. */
  hasPools?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
  bracket: undefined,
  hasPools: false,
});

const rounds = computed(() => treeRounds(props.bracket?.rounds ?? []));
// "Bye", "Winner of QF2", "Loser of SF1" for the sides whose player is not known yet (item 8).
const slotLabels = computed(() => bracketSlotLabels(rounds.value));
const selectedRound = ref(0);

watch(rounds, (list) => {
  if (selectedRound.value >= list.length) selectedRound.value = 0;
});

/** The status line at the top of a box: the time, "Live · Court 5", or "Final". */
const statusLine = (m: MatchSnapshot): { text: string; tone: 'live' | 'final' | 'time' } | null => {
  if (m.bye) return null;
  if (m.status === 'in_progress') return { text: m.court ? `Live · ${m.court}` : 'Live', tone: 'live' };
  if (m.status === 'completed') return { text: finalLabel(m.score), tone: 'final' };
  const time = formatMatchTime(m.time);
  return time ? { text: time, tone: 'time' } : null;
};

// Swiping left or right on a phone changes the round.
let touchStartX: number | null = null;
const onTouchStart = (event: TouchEvent): void => {
  touchStartX = event.changedTouches[0]?.clientX ?? null;
};
const onTouchEnd = (event: TouchEvent): void => {
  if (touchStartX === null) return;
  const dx = (event.changedTouches[0]?.clientX ?? touchStartX) - touchStartX;
  touchStartX = null;
  if (Math.abs(dx) < 50) return;
  const next = selectedRound.value + (dx < 0 ? 1 : -1);
  if (next >= 0 && next < rounds.value.length) selectedRound.value = next;
};
</script>

<template>
  <div class="bracket-tab">
    <div
      v-if="rounds.length === 0"
      class="bracket-tab__empty"
      data-testid="bracket-empty"
    >
      <v-icon
        size="32"
        color="grey"
      >
        mdi-tournament
      </v-icon>
      <template v-if="hasPools">
        <p class="bracket-tab__empty-title">
          Knockout draw not made yet
        </p>
        <p>The bracket appears when pool play finishes.</p>
      </template>
      <p v-else>
        Bracket not available yet
      </p>
    </div>

    <template v-else>
      <!-- Round picker (phone only) -->
      <v-chip-group
        v-model="selectedRound"
        mandatory
        selected-class="bracket-picker__chip--active"
        class="bracket-picker"
        aria-label="Round"
      >
        <v-chip
          v-for="(r, ri) in rounds"
          :key="r.key"
          :value="ri"
          class="bracket-picker__chip"
          variant="outlined"
        >
          {{ r.short }}
        </v-chip>
      </v-chip-group>

      <div
        class="bracket-tree"
        data-testid="bracket-tree"
        @touchstart.passive="onTouchStart"
        @touchend.passive="onTouchEnd"
      >
        <section
          v-for="(r, ri) in rounds"
          :key="r.key"
          class="bracket-col"
          :class="{ 'bracket-col--selected': ri === selectedRound }"
          data-testid="bracket-round"
        >
          <h3 class="bracket-col__title">
            {{ r.title }}
          </h3>
          <div class="bracket-col__body">
            <div
              v-for="(pair, pi) in inPairs(r.round.matches)"
              :key="pi"
              class="bracket-pair"
              :class="{ 'bracket-pair--join': r.feedsNext && pair.length === 2 }"
            >
              <div
                v-for="match in pair"
                :key="match.id"
                class="bracket-slot"
                :class="{ 'bracket-slot--out': r.feedsNext, 'bracket-slot--in': ri > 0 && rounds[ri - 1].feedsNext }"
              >
                <article
                  class="bracket-box"
                  :class="{ 'bracket-box--live': match.status === 'in_progress' }"
                  :aria-label="matchAriaLabel(match, slotLabels.get(match.id))"
                  data-testid="bracket-box"
                >
                  <div
                    v-if="statusLine(match)"
                    class="bracket-box__status"
                    :class="`bracket-box__status--${statusLine(match)?.tone}`"
                  >
                    <time
                      v-if="statusLine(match)?.tone === 'time' && match.time"
                      :datetime="match.time"
                    >{{ statusLine(match)?.text }}</time>
                    <template v-else>
                      {{ statusLine(match)?.text }}
                    </template>
                  </div>
                  <MatchScoreRows
                    :match="match"
                    :slot-labels="slotLabels.get(match.id)"
                  />
                </article>
              </div>
            </div>
          </div>
        </section>
      </div>
    </template>
  </div>
</template>

<style scoped>
.bracket-tab {
  padding: 12px;
  min-height: 200px;
}
.bracket-tab__empty {
  text-align: center;
  padding: 40px 16px;
  color: rgba(255, 255, 255, 0.7);
  font-size: 13px;
}
.bracket-tab__empty-title {
  font-size: 15px;
  font-weight: 700;
  color: #e6edf3;
  margin: 8px 0 4px;
}

/* ── Round picker: phone only ─────────────────── */
.bracket-picker {
  display: none;
}
.bracket-picker__chip {
  min-height: 44px;
  color: rgba(255, 255, 255, 0.82);
}
.bracket-picker__chip--active {
  background: rgba(96, 165, 250, 0.18);
  color: #bfdbfe;
}

/* ── Tree: desktop ────────────────────────────── */
.bracket-tree {
  display: flex;
  align-items: stretch;
  gap: 32px;
  width: max-content;
  max-width: 100%;
  margin: 0 auto;
  overflow-x: auto;
  padding-bottom: 8px;
}
.bracket-col {
  display: flex;
  flex-direction: column;
  flex: 0 0 240px;
  width: 240px;
}
.bracket-col__title {
  margin: 0 0 8px;
  font-family: 'Barlow Condensed', 'Inter', sans-serif;
  font-size: 14px;
  font-weight: 700;
  letter-spacing: 0.04em;
  color: rgba(255, 255, 255, 0.82);
}
.bracket-col__body {
  flex: 1;
  display: flex;
  flex-direction: column;
}
.bracket-pair {
  flex: 1;
  display: flex;
  flex-direction: column;
  position: relative;
}
.bracket-slot {
  flex: 1;
  display: flex;
  align-items: center;
  position: relative;
  padding: 4px 0;
}
.bracket-box {
  width: 100%;
  background: #1e293b;
  border: 1px solid rgba(255, 255, 255, 0.08);
  border-radius: 8px;
  padding: 8px 10px;
}
.bracket-box--live {
  border-color: rgba(245, 158, 11, 0.55);
}
.bracket-box__status {
  font-size: 11px;
  margin-bottom: 4px;
  color: rgba(255, 255, 255, 0.7);
  font-variant-numeric: tabular-nums;
}
.bracket-box__status--live {
  color: #f59e0b;
  font-weight: 700;
}
.bracket-box__status--final {
  color: rgba(255, 255, 255, 0.82);
  font-weight: 600;
}

/* Connectors: a stub out of each box, a vertical joiner per pair, a stub into the next round. */
.bracket-slot--out::after,
.bracket-slot--in::before {
  content: '';
  position: absolute;
  top: 50%;
  width: 16px;
  border-top: 1px solid rgba(255, 255, 255, 0.2);
}
.bracket-slot--out::after { right: -16px; }
.bracket-slot--in::before { left: -16px; }
.bracket-pair--join::after {
  content: '';
  position: absolute;
  right: -16px;
  top: 25%;
  bottom: 25%;
  border-right: 1px solid rgba(255, 255, 255, 0.2);
}

/* ── Phone: one round at a time ───────────────── */
@media (max-width: 599px) {
  .bracket-picker {
    display: block;
    margin-bottom: 8px;
  }
  .bracket-tree {
    display: block;
    width: 100%;
    overflow-x: hidden;
  }
  .bracket-col {
    display: none;
    width: 100%;
  }
  .bracket-col--selected {
    display: flex;
  }
  .bracket-slot--out::after,
  .bracket-slot--in::before,
  .bracket-pair--join::after {
    display: none;
  }
}
</style>
