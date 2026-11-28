<script setup lang="ts">
import { computed } from 'vue';
import type { LeaderboardEntry, TiebreakerResolution } from '@/types/leaderboard';

import TiebreakerTooltip from './TiebreakerTooltip.vue';

const props = defineProps<{
  entries: LeaderboardEntry[];
  loading: boolean;
  tiebreakerResolutions: TiebreakerResolution[];
  showCategory?: boolean;
  showStatus?: boolean;
  dense?: boolean;
  bracketParticipantIds?: Set<string>;
  /** Phone columns: #, Participant, W-L, Pts. */
  compact?: boolean;
}>();

const showStatus = computed(() => props.showStatus ?? true);

const resolutionMap = computed(() => {
  const map = new Map<string, TiebreakerResolution>();
  for (const r of props.tiebreakerResolutions) {
    for (const id of r.registrationIds) {
      if (!map.has(id)) map.set(id, r);
    }
  }
  return map;
});

// #295 columns: #, Participant, P, W, L, Pts, +/-  (phone: #, Participant, W-L, Pts).
// Sets and points for/against stay in the expanded row.
const compactHeaders = computed(() => {
  if (props.compact) {
    return [
      { key: 'rank', title: '#', width: '40px', align: 'center' as const },
      { key: 'participant', title: 'Participant' },
      { key: 'record', title: 'W-L', width: '56px', align: 'center' as const },
      { key: 'matchPoints', title: 'Pts', width: '48px', align: 'center' as const },
    ];
  }
  const cols = [
    { key: 'rank', title: '#', width: '56px', align: 'center' as const },
    { key: 'participant', title: 'Participant', width: '32%' },
    ...(props.showCategory
      ? [{ key: 'category', title: 'Category', width: '130px' }]
      : []),
    ...(showStatus.value
      ? [{ key: 'status', title: 'Status', width: '110px' }]
      : []),
    { key: 'played', title: 'P', width: '56px', align: 'center' as const },
    { key: 'won', title: 'W', width: '56px', align: 'center' as const },
    { key: 'lost', title: 'L', width: '56px', align: 'center' as const },
    { key: 'matchPoints', title: 'Pts', width: '64px', align: 'center' as const },
    { key: 'pointDiff', title: '+/-', width: '72px', align: 'center' as const },
  ];
  return cols;
});

/** Ranks held by two or more rows that have played: only those rows are actually level. */
const tiedRanks = computed(() => {
  const counts = new Map<number, number>();
  for (const entry of props.entries) {
    if (entry.matchesPlayed === 0) continue;
    counts.set(entry.rank, (counts.get(entry.rank) ?? 0) + 1);
  }
  return new Set([...counts.entries()].filter(([, count]) => count > 1).map(([rank]) => rank));
});

function isTied(entry: LeaderboardEntry): boolean {
  return entry.matchesPlayed > 0 && tiedRanks.value.has(entry.rank) && resolutionMap.value.has(entry.registrationId);
}

function rankColor(rank: number): string {
  if (rank === 1) return 'rgba(255,215,0,0.12)';
  if (rank === 2) return 'rgba(192,192,192,0.12)';
  if (rank === 3) return 'rgba(205,127,50,0.12)';
  return '';
}

function rankIcon(rank: number): string | null {
  if (rank === 1) return 'mdi-medal';
  if (rank === 2) return 'mdi-medal';
  if (rank === 3) return 'mdi-medal';
  return null;
}

function rankIconColor(rank: number): string {
  if (rank === 1) return '#FFD700';
  if (rank === 2) return '#C0C0C0';
  if (rank === 3) return '#CD7F32';
  return '';
}

function diffText(val: number): string {
  if (val > 0) return `+${val}`;
  return String(val);
}

function diffColorClass(val: number): string {
  if (val > 0) return 'text-success';
  if (val < 0) return 'text-error';
  return 'text-medium-emphasis';
}

const STEP_LABELS_SHORT: Record<string, string> = {
  head_to_head: 'Head-to-Head result',
  game_difference: 'Set Difference/match',
  point_difference: 'Point Difference/match',
  equal: 'Equal Standing',
  match_wins: 'Match Wins',
};

function fmt(val: number): string {
  return val > 0 ? `+${val}` : String(val);
}

function statusLabel(entry: LeaderboardEntry): string {
  if (props.bracketParticipantIds) {
    return props.bracketParticipantIds.has(entry.registrationId) ? 'Qualified' : 'Eliminated';
  }
  if (entry.matchesPlayed === 0) return 'Awaiting';
  if (entry.eliminated) return 'Eliminated';
  if (entry.rank === 1) return 'Leader';
  if (entry.rank <= 3) return 'Podium';
  return 'Active';
}

function statusColor(entry: LeaderboardEntry): string {
  if (props.bracketParticipantIds) {
    return props.bracketParticipantIds.has(entry.registrationId) ? 'success' : 'error';
  }
  if (entry.matchesPlayed === 0) return 'grey';
  if (entry.eliminated) return 'error';
  if (entry.rank === 1) return 'warning';
  if (entry.rank <= 3) return 'success';
  return 'info';
}
</script>

<template>
  <v-data-table
    :items="entries"
    :headers="compactHeaders.map(h => ({ title: h.title, key: h.key, sortable: false, align: h.align || 'start' }))"
    :loading="loading"
    class="leaderboard-table rounded-lg"
    :class="{ 'dense-table': dense }"
    show-expand
    item-value="participantName"
  >
    <!-- Expand toggle with a name (#303): Vuetify's default chevron button has none. -->
    <template #[`item.data-table-expand`]="{ item, internalItem, isExpanded, props: expandProps }">
      <v-btn
        v-bind="expandProps"
        :aria-label="`Details for ${item.participantName}`"
        :aria-expanded="isExpanded(internalItem)"
      />
    </template>

    <!-- Column header tooltips -->
    <template #header.matchPoints>
      <v-tooltip
        location="top"
        max-width="260"
        text="Points: 2 for a win (walkover wins included), 1 for a loss played. Primary ranking key (BWF Art. 16.1)"
      >
        <template #activator="{ props: tp }">
          <span
            v-bind="tp"
            class="cursor-help"
          >
            Pts
          </span>
        </template>
      </v-tooltip>
    </template>

    <template #header.played>
      <v-tooltip
        location="top"
        max-width="260"
        text="Matches played, including walkover wins from BYE slots."
      >
        <template #activator="{ props: tp }">
          <span
            v-bind="tp"
            class="cursor-help"
          >
            P
          </span>
        </template>
      </v-tooltip>
    </template>

    <template #header.pointDiff>
      <v-tooltip
        location="top"
        max-width="300"
        text="Point Difference (PD) = Points For minus Points Against. Tiebreaker #3. Walkovers count as 0-0 and are excluded from PD. Normalized per match played for fairness across pools."
      >
        <template #activator="{ props: tp }">
          <span
            v-bind="tp"
            class="cursor-help"
          >
            +/-
          </span>
        </template>
      </v-tooltip>
    </template>
    <template #item.rank="{ item }">
      <div
        v-if="item.matchesPlayed === 0"
        class="text-center text-medium-emphasis"
      >
        —
      </div>
      <div
        v-else
        class="d-flex align-center justify-center"
        :style="{ background: rankColor(item.rank), borderRadius: '4px', padding: '2px 4px' }"
      >
        <v-icon
          v-if="rankIcon(item.rank)"
          :icon="rankIcon(item.rank)!"
          :color="rankIconColor(item.rank)"
          size="18"
          class="mr-1"
        />
        <span :class="item.rank <= 3 ? 'font-weight-bold' : ''">{{ item.rank }}</span>
      </div>
    </template>

    <template #item.participant="{ item }">
      <div
        class="d-flex align-center flex-wrap leaderboard-participant"
        :class="{ 'leaderboard-participant--out': item.eliminated }"
      >
        <span :class="item.eliminated ? '' : 'font-weight-medium'">
          {{ item.participantName }}
        </span>
        <!-- Eliminated: shown in words, not by colour only -->
        <span
          v-if="item.eliminated"
          class="ml-1 text-caption"
        >Out</span>
        <TiebreakerTooltip
          v-if="isTied(item)"
          :resolution="resolutionMap.get(item.registrationId)!"
        />
      </div>
    </template>

    <template
      v-if="showCategory"
      #item.category="{ item }"
    >
      <v-chip
        size="x-small"
        variant="tonal"
        color="secondary"
      >
        {{ item.categoryName }}
      </v-chip>
    </template>

    <template
      v-if="showStatus"
      #item.status="{ item }"
    >
      <v-chip
        size="small"
        :color="statusColor(item)"
        variant="tonal"
      >
        {{ statusLabel(item) }}
      </v-chip>
    </template>

    <template #item.matchPoints="{ item }">
      <span class="font-weight-bold">{{ item.matchPoints }}</span>
    </template>

    <template #item.record="{ item }">
      <span>{{ item.matchesWon }}-{{ item.matchesLost }}</span>
    </template>

    <template #item.played="{ item }">
      <span>{{ item.matchesPlayed }}</span>
    </template>

    <template #item.won="{ item }">
      <span>{{ item.matchesWon }}</span>
    </template>

    <template #item.lost="{ item }">
      <span>{{ item.matchesLost }}</span>
    </template>

    <template #item.pointDiff="{ item }">
      <span :class="diffColorClass(item.pointDifference)">
        {{ diffText(item.pointDifference) }}
      </span>
    </template>

    <template #expanded-row="{ columns, item }">
      <tr>
        <td
          :colspan="columns.length"
          class="pa-0"
        >
          <div class="pa-2">
            <div class="text-subtitle-2 mb-2 font-weight-medium">
              <v-icon
                icon="mdi-history"
                size="18"
                class="mr-1"
              />
              Match Statistics for {{ item.participantName }}
            </div>
            <v-row dense>
              <v-col
                cols="6"
                sm="3"
              >
                <v-card
                  variant="outlined"
                  class="pa-2"
                >
                  <div class="text-caption text-medium-emphasis">
                    Match Record
                  </div>
                  <div class="text-h6 font-weight-bold">
                    {{ item.matchesWon }}-{{ item.matchesLost }}
                  </div>
                </v-card>
              </v-col>
              <v-col
                cols="6"
                sm="3"
              >
                <v-card
                  variant="outlined"
                  class="pa-2"
                >
                  <div class="text-caption text-medium-emphasis">
                    Match Points
                  </div>
                  <div class="text-h6 font-weight-bold">
                    {{ item.matchPoints }}
                  </div>
                </v-card>
              </v-col>
              <v-col
                cols="6"
                sm="3"
              >
                <v-card
                  variant="outlined"
                  class="pa-2"
                >
                  <div class="text-caption text-medium-emphasis">
                    Sets Won
                  </div>
                  <div class="text-h6 font-weight-bold text-success">
                    {{ item.gamesWon }}
                  </div>
                </v-card>
              </v-col>
              <v-col
                cols="6"
                sm="3"
              >
                <v-card
                  variant="outlined"
                  class="pa-2"
                >
                  <div class="text-caption text-medium-emphasis">
                    Sets Lost
                  </div>
                  <div class="text-h6 font-weight-bold text-error">
                    {{ item.gamesLost }}
                  </div>
                </v-card>
              </v-col>
              <v-col
                cols="6"
                sm="3"
              >
                <v-card
                  variant="outlined"
                  class="pa-2"
                >
                  <div class="text-caption text-medium-emphasis">
                    Points For
                  </div>
                  <div class="text-h6 font-weight-bold">
                    {{ item.pointsFor }}
                  </div>
                </v-card>
              </v-col>
              <v-col
                cols="6"
                sm="3"
              >
                <v-card
                  variant="outlined"
                  class="pa-2"
                >
                  <div class="text-caption text-medium-emphasis">
                    Points Against
                  </div>
                  <div class="text-h6 font-weight-bold">
                    {{ item.pointsAgainst }}
                  </div>
                </v-card>
              </v-col>
              <v-col
                cols="6"
                sm="3"
              >
                <v-card
                  variant="outlined"
                  class="pa-2"
                >
                  <div class="text-caption text-medium-emphasis">
                    Set Diff
                  </div>
                  <div
                    class="text-h6 font-weight-bold"
                    :class="diffColorClass(item.gameDifference)"
                  >
                    {{ diffText(item.gameDifference) }}
                  </div>
                </v-card>
              </v-col>
              <v-col
                cols="6"
                sm="3"
              >
                <v-card
                  variant="outlined"
                  class="pa-2"
                >
                  <div class="text-caption text-medium-emphasis">
                    Point Diff
                  </div>
                  <div
                    class="text-h6 font-weight-bold"
                    :class="diffColorClass(item.pointDifference)"
                  >
                    {{ diffText(item.pointDifference) }}
                  </div>
                </v-card>
              </v-col>
            </v-row>

            <!-- Tiebreaker receipt — only shown if this entry was in a resolved tie -->
            <div
              v-if="resolutionMap.has(item.registrationId) &&
                resolutionMap.get(item.registrationId)!.resolvedValues?.length === 2"
              class="mt-3"
            >
              <div class="text-subtitle-2 mb-2 font-weight-medium">
                <v-icon
                  icon="mdi-scale-balance"
                  size="16"
                  color="warning"
                  class="mr-1"
                />
                Tiebreaker Receipt
              </div>

              <!-- Determine which entry is "this" player and which is "the other" -->
              <template
                v-for="res in [resolutionMap.get(item.registrationId)!]"
                :key="res.tiedRank"
              >
                <v-alert
                  type="warning"
                  variant="tonal"
                  density="compact"
                  class="text-caption"
                >
                  <!-- Winner line -->
                  <span class="font-weight-bold">
                    {{ res.resolvedValues![0].participantName }}
                  </span>
                  ranked higher by
                  <strong>{{ STEP_LABELS_SHORT[res.step] }}</strong>

                  <!-- Metric chips inline -->
                  <div class="d-flex flex-wrap gap-1 mt-1">
                    <v-chip
                      v-for="(metric, i) in res.resolvedValues![0].metrics"
                      :key="i"
                      size="x-small"
                      :color="metric.decided ? 'success' : metric.tied ? 'grey' : 'default'"
                      :variant="metric.decided ? 'flat' : 'tonal'"
                    >
                      {{ metric.label }}:
                      {{ fmt(res.resolvedValues![0].metrics[i].value) }}
                      {{ metric.tied ? '=' : metric.decided ? '>' : '' }}
                      {{ fmt(res.resolvedValues![1].metrics[i].value) }}
                      <v-icon
                        v-if="metric.decided"
                        size="10"
                        class="ml-1"
                      >
                        mdi-check
                      </v-icon>
                    </v-chip>
                  </div>
                </v-alert>
              </template>
            </div>

            <div
              v-if="item.firstMatchAt || item.lastMatchAt"
              class="mt-3 text-caption text-medium-emphasis"
            >
              <v-icon
                icon="mdi-calendar-clock"
                size="14"
                class="mr-1"
              />
              <span v-if="item.firstMatchAt">First: {{ item.firstMatchAt.toLocaleDateString() }}</span>
              <span
                v-if="item.firstMatchAt && item.lastMatchAt"
                class="mx-2"
              >•</span>
              <span v-if="item.lastMatchAt">Last: {{ item.lastMatchAt.toLocaleDateString() }}</span>
            </div>
          </div>
        </td>
      </tr>
    </template>
  </v-data-table>
</template>

<style scoped>
.leaderboard-table :deep(tbody tr:hover) {
  background-color: rgba(var(--v-theme-primary), 0.04) !important;
}

/* Prevent ALL header cells from wrapping */
.leaderboard-table :deep(thead th) {
  white-space: nowrap !important;
}

/* Tooltip-activated header spans should also not wrap */
.leaderboard-table :deep(thead th span) {
  white-space: nowrap;
}

.cursor-help {
  cursor: help;
}

/* Eliminated rows stay in the list at 70% opacity with the word "Out". */
.leaderboard-participant--out {
  opacity: 0.7;
}

.leaderboard-participant {
  min-width: 0;
  overflow-wrap: anywhere;
}
</style>
