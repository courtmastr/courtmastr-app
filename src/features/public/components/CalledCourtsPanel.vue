<script setup lang="ts">
// Next-up board (spec 02 section 4.5): "Report to {court}" for every court with a called match, on the TV display
// and the overlay board. Dark surfaces only. Status shown by a dot and the CALLED label, never by a side stripe.
import { computed, onMounted, onUnmounted, ref } from 'vue';
import type { PublicCourt } from '@/stores/publicTournament';
import { calledAgoLabel, calledCourtCards } from '@/features/public/utils/calledCourts';

const props = withDefaults(
  defineProps<{
    courts: readonly PublicCourt[];
    /** Larger type for the overlay board. */
    size?: 'display' | 'overlay';
  }>(),
  { size: 'display' },
);

const now = ref(Date.now());
let ticker: ReturnType<typeof setInterval> | null = null;
onMounted(() => {
  ticker = setInterval(() => (now.value = Date.now()), 15_000);
});
onUnmounted(() => {
  if (ticker) clearInterval(ticker);
});

const cards = computed(() => calledCourtCards(props.courts));
</script>

<template>
  <section
    v-if="cards.length > 0"
    class="called-panel"
    :class="`called-panel--${size}`"
    aria-label="Players called to court"
    data-testid="called-courts"
  >
    <h2 class="called-panel__title">
      <span
        class="called-panel__dot"
        aria-hidden="true"
      />
      Called
    </h2>
    <div class="called-panel__grid">
      <article
        v-for="card in cards"
        :key="card.courtId"
        class="called-card"
        :data-testid="`called-court-${card.courtId}`"
      >
        <div class="called-card__court">
          Report to {{ card.courtName }}
        </div>
        <div class="called-card__names">
          {{ card.side1 }} <span class="called-card__vs">vs</span> {{ card.side2 }}
        </div>
        <div class="called-card__meta">
          <span>{{ calledAgoLabel(card.calledAt, now) }}</span>
          <span v-if="card.categoryName"> · {{ card.categoryName }}</span>
        </div>
      </article>
    </div>
  </section>
</template>

<style scoped>
.called-panel {
  color: #fff;
}

.called-panel__title {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0 0 8px;
  font-size: 0.78rem;
  font-weight: 700;
  letter-spacing: 0.1em;
  text-transform: uppercase;
}

.called-panel__dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: #f59e0b; /* amber 500 on the dark page: 8.3:1 against #0c101c */
}

.called-panel__grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: 8px;
}

.called-card {
  padding: 10px 12px;
  border: 1px solid rgba(245, 158, 11, 0.55);
  border-radius: 10px;
  background: rgba(245, 158, 11, 0.12);
  min-width: 0;
}

.called-card__court {
  font-family: 'Barlow Condensed', 'Arial Narrow', sans-serif;
  font-size: 1.35rem;
  font-weight: 700;
  line-height: 1.1;
  color: #fcd34d;
}

.called-card__names {
  margin-top: 4px;
  font-size: 1rem;
  font-weight: 600;
  overflow-wrap: anywhere;
}

.called-card__vs {
  font-weight: 400;
  opacity: 0.7;
}

.called-card__meta {
  margin-top: 4px;
  font-size: 0.8rem;
  color: rgba(255, 255, 255, 0.75);
  font-variant-numeric: tabular-nums;
}

.called-panel--overlay .called-panel__title {
  font-size: 1.6rem;
}

.called-panel--overlay .called-card__court {
  font-size: 2rem;
}

.called-panel--overlay .called-card__names {
  font-size: 1.4rem;
}

.called-panel--overlay .called-card__meta {
  font-size: 1.05rem;
}

@media (max-width: 600px) {
  .called-panel__grid {
    grid-template-columns: 1fr;
  }
}
</style>
