<script setup lang="ts">
// Public league table (spec 05 5c): the season over closed sessions, and the latest closed session. Names and numbers only.
import { computed, onMounted, ref, watch } from 'vue';
import { fetchPublicLeagueStandings, type PublicLeagueStandings } from '@/services/publicReadModels';

const props = defineProps<{ slug: string }>();

const data = ref<PublicLeagueStandings | null>(null);
const loaded = ref(false);
const view = ref<'season' | 'latest'>('season');

const load = async (): Promise<void> => {
  try {
    const result = await fetchPublicLeagueStandings(props.slug);
    if (result.kind === 'fresh') data.value = result.data;
    if (result.kind === 'missing') data.value = null;
  } catch (err) {
    console.error('Error loading the league table:', err);
  } finally {
    loaded.value = true;
  }
};

const rows = computed(() => (view.value === 'season' ? data.value?.season : data.value?.latestSession?.rows) ?? []);
const dayLabel = (day: string): string => new Date(`${day}T12:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
const signed = (n: number): string => (n > 0 ? `+${n}` : String(n));

onMounted(load);
watch(() => props.slug, load);
</script>

<template>
  <section
    class="league-table"
    aria-label="League table"
  >
    <div
      v-if="loaded && rows.length === 0"
      class="league-table__empty"
    >
      <v-icon
        size="32"
        color="grey"
      >
        mdi-podium
      </v-icon>
      <p>The table appears once the first session is closed.</p>
    </div>
    <template v-else-if="data">
      <div
        class="league-table__switch"
        role="tablist"
      >
        <button
          type="button"
          role="tab"
          class="league-table__chip"
          :class="{ 'league-table__chip--on': view === 'season' }"
          :aria-selected="view === 'season'"
          @click="view = 'season'"
        >
          Season · {{ data.sessionsPlayed }} {{ data.sessionsPlayed === 1 ? 'session' : 'sessions' }}
        </button>
        <button
          v-if="data.latestSession"
          type="button"
          role="tab"
          class="league-table__chip"
          :class="{ 'league-table__chip--on': view === 'latest' }"
          :aria-selected="view === 'latest'"
          @click="view = 'latest'"
        >
          {{ data.latestSession.name }} · {{ dayLabel(data.latestSession.day) }}
        </button>
      </div>
      <table class="league-table__grid">
        <thead>
          <tr>
            <th scope="col">
              #
            </th>
            <th
              scope="col"
              class="league-table__name"
            >
              Player
            </th>
            <th scope="col">
              P
            </th>
            <th scope="col">
              W
            </th>
            <th scope="col">
              +/-
            </th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="r in rows"
            :key="`${r.rank}-${r.name}`"
          >
            <td>{{ r.rank }}</td>
            <td class="league-table__name">
              {{ r.name }}
            </td>
            <td>{{ r.played }}</td>
            <td>{{ r.won }}</td>
            <td>{{ signed(r.pointsDifference) }}</td>
          </tr>
        </tbody>
      </table>
    </template>
  </section>
</template>

<style scoped>
.league-table {
  min-height: 200px;
  padding: 12px 8px;
}
.league-table__empty {
  text-align: center;
  padding: 40px 16px;
  color: rgba(255, 255, 255, 0.7);
  font-size: 13px;
}
.league-table__switch {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 12px;
}
.league-table__chip {
  min-height: 44px;
  padding: 0 14px;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  background: #1e293b;
  color: #e6edf3;
  font-size: 14px;
  cursor: pointer;
  touch-action: manipulation;
}
.league-table__chip--on {
  background: #e6edf3;
  color: #0f172a;
  border-color: #e6edf3;
}
.league-table__chip:focus-visible {
  outline: 2px solid #3b82f6;
  outline-offset: 2px;
}
.league-table__grid {
  width: 100%;
  border-collapse: collapse;
  color: #e6edf3;
  font-size: 14px;
  font-variant-numeric: tabular-nums;
}
.league-table__grid th {
  color: rgba(255, 255, 255, 0.7);
  font-weight: 600;
  font-size: 12px;
  text-align: right;
  padding: 8px 6px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.12);
}
.league-table__grid td {
  text-align: right;
  padding: 10px 6px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.06);
}
.league-table__grid .league-table__name {
  text-align: left;
  width: 100%;
}
</style>
