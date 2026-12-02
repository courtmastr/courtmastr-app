<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import BaseDialog from '@/components/common/BaseDialog.vue';
import { usePoolLeveling } from '@/composables/usePoolLeveling';
import {
  applyTieResolutions,
  computeEliminationPreview,
  CUT_TIE_ID,
  crossPoolDraw,
  drawEntriesFor,
  firstRoundMatchLabel,
  suggestBracketFormat,
  quickPickSizes,
  nearestBracketSize,
  type PoolLevelParticipant,
  type QualifierTie,
  type TieResolution,
  type TieResolutionMethod,
} from '@courtmastr/domain';
import { useNotificationStore } from '@/stores/notifications';
import { useBracketStore } from '@/stores/brackets';
import type { QualifierCutMode } from '@/types';

// ---------------------------------------------------------------------------
// Props / emits
// ---------------------------------------------------------------------------
const props = defineProps<{
  modelValue: boolean;
  tournamentId: string;
  categoryId: string;
  categoryName?: string;
}>();

const emit = defineEmits<{
  (e: 'update:modelValue', val: boolean): void;
  (e: 'generated'): void;
}>();

// ---------------------------------------------------------------------------
// Store / composable instances
// ---------------------------------------------------------------------------
const poolLeveling = usePoolLeveling();
const bracketStore = useBracketStore();
const notificationStore = useNotificationStore();

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
const cutMode = ref<QualifierCutMode>('global_top_n');
const qualifierCount = ref(8);
const isGenerating = ref(false);

// ---------------------------------------------------------------------------
// Load preview on open
// ---------------------------------------------------------------------------
const loadError = ref<string | null>(null);

watch(
  () => props.modelValue,
  async (open) => {
    if (!open) {
      loadError.value = null;
      return;
    }
    loadError.value = null;
    try {
      await poolLeveling.generatePreview(props.tournamentId, props.categoryId, 1);
      // Default N to nearest clean bracket size ≤ totalPlayers
      const total = poolLeveling.preview.value?.participants.length ?? 0;
      qualifierCount.value = nearestBracketSize(total) || total;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to load pool rankings';
      loadError.value = msg;
      notificationStore.showToast('error', msg);
    }
  },
  { immediate: true }
);

// ---------------------------------------------------------------------------
// Derived
// ---------------------------------------------------------------------------
// Server ranks (R-03): a fully tied pool has no natural order, and the client's fallback order can differ from the
// server's. The pool cut preview carries the server's pool and global ranks, so the cut, the ties and the draw shown
// here are computed from exactly the ranks the server draws from.
const serverRanks = ref<Map<string, { poolId: string; poolRank: number; globalRank: number }>>(new Map());
const allParticipants = computed<PoolLevelParticipant[]>(() =>
  (poolLeveling.preview.value?.participants ?? []).map((p) => {
    const rank = serverRanks.value.get(p.registrationId);
    return rank ? { ...p, ...rank } : p;
  })
);
const totalPlayers = computed(() => allParticipants.value.length);
const pendingMatches = computed(() => poolLeveling.preview.value?.pendingMatches ?? 0);
const isPoolComplete = computed(() => pendingMatches.value === 0);

const preview = computed(() =>
  allParticipants.value.length > 0
    ? computeEliminationPreview(allParticipants.value, qualifierCount.value, cutMode.value)
    : null
);

const formatSuggestion = computed(() =>
  preview.value ? suggestBracketFormat(preview.value.advancing.length) : null
);

const quickPicks = computed(() => quickPickSizes(totalPlayers.value));

// ---------------------------------------------------------------------------
// Unbreakable ties for a qualifying place (PD-3): the server finds them; the organizer chooses or draws lots.
// ---------------------------------------------------------------------------
const ties = ref<QualifierTie[]>([]);
const tieChoices = ref<Record<string, string[]>>({});
const tieMethods = ref<Record<string, TieResolutionMethod>>({});
const tiesLoading = ref(false);
let tieRequest = 0;

async function loadTies(): Promise<void> {
  const request = ++tieRequest;
  ties.value = [];
  tieChoices.value = {};
  tieMethods.value = {};
  // Every cut mode takes a pool's teams in pool order, so a tie inside a pool can decide who advances in any mode.
  if (!props.modelValue || !isPoolComplete.value || totalPlayers.value === 0) return;
  tiesLoading.value = true;
  try {
    const mode = cutMode.value;
    const cut = await bracketStore.previewPoolCut(
      props.tournamentId,
      props.categoryId,
      mode === 'top_n_per_pool' ? { mode, perPool: qualifierCount.value } : { mode, count: qualifierCount.value }
    );
    if (request !== tieRequest) return;
    const ranks = new Map<string, { poolId: string; poolRank: number; globalRank: number }>();
    for (const pool of cut.pools) {
      for (const row of pool.standings) {
        if (row.poolRank === undefined || row.globalRank === undefined) continue;
        ranks.set(row.registrationId, { poolId: row.poolId ?? pool.poolId, poolRank: row.poolRank, globalRank: row.globalRank });
      }
    }
    serverRanks.value = ranks;
    ties.value = (cut.ties ?? []).map((t) => ({ poolId: t.poolId, poolLabel: t.label, places: t.places, registrationIds: t.registrationIds }));
  } catch (err) {
    console.error('Error loading pool qualifier ties:', err);
  } finally {
    if (request === tieRequest) tiesLoading.value = false;
  }
}

watch([() => props.modelValue, cutMode, qualifierCount, totalPlayers, pendingMatches], () => {
  void loadTies();
});

const participantById = computed(() => new Map(allParticipants.value.map((p) => [p.registrationId, p])));
const participantName = (id: string): string => participantById.value.get(id)?.participantName ?? 'Unknown';

const tieResolutions = computed<TieResolution[]>(() =>
  ties.value
    .filter((tie) => (tieChoices.value[tie.poolId] ?? []).length === tie.places)
    .map((tie) => ({ poolId: tie.poolId, advancingRegistrationIds: tieChoices.value[tie.poolId], method: tieMethods.value[tie.poolId] ?? 'organizer' }))
);
const unresolvedTies = computed(() => ties.value.filter((tie) => !tieResolutions.value.some((r) => r.poolId === tie.poolId)));

function tieItems(tie: QualifierTie): { title: string; value: string }[] {
  return tie.registrationIds.map((id) => ({ title: participantName(id), value: id }));
}

function chooseTie(tie: QualifierTie, ids: string[]): void {
  tieChoices.value = { ...tieChoices.value, [tie.poolId]: ids.slice(-tie.places) };
  tieMethods.value = { ...tieMethods.value, [tie.poolId]: 'organizer' };
}

function drawLots(tie: QualifierTie): void {
  const pool = [...tie.registrationIds];
  for (let i = pool.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  tieChoices.value = { ...tieChoices.value, [tie.poolId]: pool.slice(0, tie.places) };
  tieMethods.value = { ...tieMethods.value, [tie.poolId]: 'lots' };
}

// The qualifier list with every settled tie applied, and the rows of the ranked table.
const advancingRows = computed<PoolLevelParticipant[]>(() => {
  if (!preview.value) return [];
  return applyTieResolutions(preview.value.advancing.map((p) => p.registrationId), ties.value, tieResolutions.value)
    .map((id) => participantById.value.get(id))
    .filter((p): p is PoolLevelParticipant => Boolean(p));
});
const eliminatedRows = computed<PoolLevelParticipant[]>(() => {
  if (!preview.value) return [];
  const advancing = new Set(advancingRows.value.map((p) => p.registrationId));
  return [...preview.value.advancing, ...preview.value.eliminated].filter((p) => !advancing.has(p.registrationId));
});

// Knockout draw preview (T-08): the same domain functions (drawEntriesFor, crossPoolDraw) and the same ranks the
// server uses, so the preview is the draw that gets made.
const drawPreview = computed<{ label: string; text: string }[]>(() => {
  if (advancingRows.value.length < 2 || unresolvedTies.value.length > 0) return [];
  const entries = drawEntriesFor(advancingRows.value.map((p) => p.registrationId), allParticipants.value, ties.value, tieResolutions.value);
  const rankOf = new Map(entries.map((e) => [e.registrationId, e.poolRank]));
  const describe = (id: string | null): string => {
    if (!id) return 'Bye';
    const p = participantById.value.get(id);
    const rank = rankOf.get(id);
    return p && rank !== undefined ? `${participantName(id)} (${p.poolLabel} #${rank})` : participantName(id);
  };
  const slots = crossPoolDraw(entries);
  const count = slots.length / 2;
  return Array.from({ length: count }, (_, i) => ({
    label: firstRoundMatchLabel(count, i),
    text: `${describe(slots[2 * i])} v ${describe(slots[2 * i + 1])}`,
  }));
});

const canGenerate = computed(
  () =>
    isPoolComplete.value &&
    advancingRows.value.length >= 2 &&
    unresolvedTies.value.length === 0 &&
    !tiesLoading.value &&
    serverRanks.value.size > 0 &&
    !isGenerating.value
);

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------
// QA-13: a knockout needs two entrants; one per pool is still valid when there are several pools.
const minCount = computed(() => (cutMode.value === 'global_top_n' ? 2 : 1));

watch(minCount, (min) => {
  if (qualifierCount.value < min) qualifierCount.value = min;
});

function adjustCount(delta: number) {
  qualifierCount.value = Math.min(
    Math.max(minCount.value, qualifierCount.value + delta),
    totalPlayers.value
  );
}

function setCount(n: number) {
  qualifierCount.value = n;
}

async function generate() {
  if (!canGenerate.value || !preview.value) return;
  isGenerating.value = true;
  try {
    await bracketStore.generatePoolEliminationBracket(
      props.tournamentId,
      props.categoryId,
      {
        advancingRegistrationIds: advancingRows.value.map((p) => p.registrationId),
        eliminationFormat: formatSuggestion.value?.format === 'double_elimination'
          ? 'double_elimination'
          : 'single_elimination',
        qualifierCount: advancingRows.value.length,
        qualifierCutMode: cutMode.value,
        // Per-pool cut: the server needs the per-pool count to apply the same cut and find the same ties.
        ...(cutMode.value === 'top_n_per_pool' ? { qualifiersPerPool: qualifierCount.value } : {}),
        tieResolutions: tieResolutions.value,
      }
    );
    notificationStore.showToast(
      'success',
      `Bracket generated — ${advancingRows.value.length} players advancing`
    );
    emit('generated');
    emit('update:modelValue', false);
  } catch (err) {
    notificationStore.showToast(
      'error',
      err instanceof Error ? err.message : 'Failed to generate bracket'
    );
  } finally {
    isGenerating.value = false;
  }
}
</script>

<template>
  <BaseDialog
    :model-value="modelValue"
    :title="`Advance to Elimination — ${categoryName ?? ''}`"
    max-width="900"
    @update:model-value="$emit('update:modelValue', $event)"
  >
    <!-- Pool incomplete warning -->
    <v-alert
      v-if="!isPoolComplete"
      type="warning"
      variant="tonal"
      class="mb-4"
      density="compact"
    >
      Pool stage is not complete. {{ pendingMatches }} match{{ pendingMatches === 1 ? '' : 'es' }} still pending.
    </v-alert>

    <!-- One-way action warning -->
    <v-alert
      type="warning"
      variant="tonal"
      density="compact"
      class="mb-4"
      icon="mdi-alert"
    >
      <strong>One-way action</strong> — Once you generate the bracket, pool play results are locked and cannot be changed.
    </v-alert>

    <div
      class="d-flex gap-4"
      style="align-items: flex-start;"
    >
      <!-- ---------------------------------------------------------------- -->
      <!-- Left panel: controls                                              -->
      <!-- ---------------------------------------------------------------- -->
      <div style="min-width: 240px; max-width: 260px;">
        <!-- Ranking method -->
        <div class="text-caption text-medium-emphasis mb-1">
          Ranking Method
        </div>
        <v-radio-group
          v-model="cutMode"
          density="compact"
          hide-details
          class="mb-4"
        >
          <v-radio
            value="global_top_n"
            label="Global Top N"
          />
          <v-radio
            value="pool_first_global"
            label="Pool Rank → then Global"
          />
          <v-radio
            value="top_n_per_pool"
            label="Top N per Pool"
          />
        </v-radio-group>

        <!-- N selector -->
        <div class="text-caption text-medium-emphasis mb-1">
          {{ cutMode === 'top_n_per_pool' ? 'Qualifiers per Pool' : 'Players Advancing' }}
        </div>
        <div class="d-flex align-center gap-2 mb-2">
          <v-btn
            icon="mdi-minus"
            aria-label="Decrease count"
            size="small"
            variant="tonal"
            :disabled="qualifierCount <= minCount"
            @click="adjustCount(-1)"
          />
          <div
            class="text-h5 font-weight-bold text-primary text-center flex-grow-1"
            style="min-width: 48px;"
          >
            {{ cutMode === 'top_n_per_pool' ? qualifierCount : (preview?.advancing.length ?? qualifierCount) }}
          </div>
          <v-btn
            icon="mdi-plus"
            aria-label="Increase count"
            size="small"
            variant="tonal"
            @click="adjustCount(1)"
          />
        </div>

        <div
          v-if="isPoolComplete && serverRanks.size > 0 && advancingRows.length < 2"
          class="text-caption text-error mb-2"
          data-testid="qualifier-minimum-hint"
        >
          A knockout draw needs at least two qualifiers.
        </div>

        <!-- Quick-pick chips -->
        <div class="d-flex flex-wrap gap-1 mb-4">
          <v-chip
            v-for="n in quickPicks"
            :key="n"
            :color="qualifierCount === n ? 'primary' : undefined"
            :variant="qualifierCount === n ? 'flat' : 'outlined'"
            size="small"
            clickable
            @click="setCount(n)"
          >
            {{ n === totalPlayers ? 'All' : n }}
          </v-chip>
        </div>

        <!-- Auto-detected format -->
        <div class="text-caption text-medium-emphasis mb-1">
          Format (auto-detected)
        </div>
        <v-chip
          v-if="formatSuggestion"
          :color="formatSuggestion.isPerfectBracket ? 'success' : 'warning'"
          variant="tonal"
          size="small"
          class="mb-4"
        >
          {{ formatSuggestion.label }}
        </v-chip>
      </div>

      <!-- ---------------------------------------------------------------- -->
      <!-- Right panel: ranked table with cutline                           -->
      <!-- ---------------------------------------------------------------- -->
      <div class="flex-grow-1">
        <!-- Unbreakable ties for a qualifying place (PD-3) -->
        <div
          v-for="tie in ties"
          :key="tie.poolId"
          class="mb-4"
          data-testid="pool-tie"
        >
          <v-alert
            type="warning"
            variant="tonal"
            density="compact"
            class="mb-2"
          >
            {{ tie.poolId === CUT_TIE_ID
              ? `${tie.registrationIds.length} teams from different pools are level on wins, games and points for the last ${tie.places === 1 ? 'place' : `${tie.places} places`}. Choose who advances.`
              : `${tie.poolLabel}: ${tie.registrationIds.length} teams are level on wins, games, points and head-to-head. Choose who advances.` }}
          </v-alert>
          <div class="d-flex align-center gap-2">
            <v-select
              :model-value="tieChoices[tie.poolId] ?? []"
              :items="tieItems(tie)"
              :label="tie.poolId === CUT_TIE_ID ? 'Advancing' : `Advancing from ${tie.poolLabel}`"
              :hint="`Choose ${tie.places}`"
              persistent-hint
              multiple
              chips
              density="compact"
              class="flex-grow-1"
              @update:model-value="(ids: string[]) => chooseTie(tie, ids)"
            />
            <v-btn
              variant="text"
              color="primary"
              min-height="44"
              data-testid="draw-lots"
              @click="drawLots(tie)"
            >
              Draw lots
            </v-btn>
          </div>
        </div>

        <!-- Knockout draw preview (T-08) -->
        <div
          v-if="drawPreview.length > 0"
          class="mb-4"
          data-testid="knockout-draw-preview"
        >
          <div class="text-subtitle-2 mb-1">
            Knockout draw preview
          </div>
          <ul class="draw-preview">
            <li
              v-for="row in drawPreview"
              :key="row.label"
              class="text-body-2"
            >
              <span class="font-weight-medium">{{ row.label }}:</span> {{ row.text }}
            </li>
          </ul>
        </div>

        <div class="d-flex justify-space-between align-center mb-2">
          <span class="text-caption text-medium-emphasis">
            Players — ranked by
            {{ cutMode === 'global_top_n' ? 'Global Score' : cutMode === 'pool_first_global' ? 'Pool Rank → Global' : 'Pool' }}
          </span>
          <span
            v-if="preview"
            class="text-caption text-medium-emphasis"
          >
            {{ eliminatedRows.length }} eliminated
          </span>
        </div>

        <v-table density="compact">
          <thead>
            <tr>
              <th style="width: 48px;">
                #
              </th>
              <th>Player</th>
              <th class="text-center">
                Pool
              </th>
              <th class="text-center">
                Pool Rank
              </th>
              <th class="text-center">
                Global Rank
              </th>
              <th class="text-center">
                Status
              </th>
            </tr>
          </thead>
          <tbody>
            <!-- Advancing rows -->
            <template v-if="preview">
              <tr
                v-for="(p, index) in advancingRows"
                :key="p.registrationId"
              >
                <td class="text-primary font-weight-bold">
                  {{ index + 1 }}
                </td>
                <td>{{ p.participantName }}</td>
                <td class="text-center">
                  <v-chip
                    size="x-small"
                    variant="tonal"
                  >
                    {{ p.poolLabel }}
                  </v-chip>
                </td>
                <td class="text-center text-body-2">
                  {{ p.poolRank }}
                </td>
                <td class="text-center text-body-2">
                  {{ p.globalRank }}
                </td>
                <td class="text-center">
                  <v-chip
                    size="x-small"
                    color="success"
                    variant="tonal"
                  >
                    Advances
                  </v-chip>
                </td>
              </tr>

              <!-- Cutline -->
              <tr v-if="eliminatedRows.length > 0">
                <td
                  colspan="6"
                  class="pa-0"
                >
                  <div
                    class="d-flex align-center gap-2 px-3 py-1 text-caption font-weight-medium"
                    style="
                      background: rgba(var(--v-theme-warning), 0.08);
                      border-top: 2px dashed rgb(var(--v-theme-warning));
                      border-bottom: 2px dashed rgb(var(--v-theme-warning));
                      color: rgb(var(--v-theme-warning));
                    "
                  >
                    <v-icon size="small">
                      mdi-content-cut
                    </v-icon>
                    CUTLINE — {{ eliminatedRows.length }} player{{ eliminatedRows.length === 1 ? '' : 's' }} eliminated
                  </div>
                </td>
              </tr>

              <!-- Eliminated rows -->
              <tr
                v-for="(p, index) in eliminatedRows"
                :key="p.registrationId"
                style="opacity: 0.45;"
              >
                <td class="text-disabled">
                  {{ advancingRows.length + index + 1 }}
                </td>
                <td
                  class="text-disabled"
                  style="text-decoration: line-through;"
                >
                  {{ p.participantName }}
                </td>
                <td class="text-center">
                  <v-chip
                    size="x-small"
                    variant="tonal"
                  >
                    {{ p.poolLabel }}
                  </v-chip>
                </td>
                <td class="text-center text-body-2 text-disabled">
                  {{ p.poolRank }}
                </td>
                <td class="text-center text-body-2 text-disabled">
                  {{ p.globalRank }}
                </td>
                <td class="text-center">
                  <v-chip
                    size="x-small"
                    color="error"
                    variant="tonal"
                  >
                    Eliminated
                  </v-chip>
                </td>
              </tr>
            </template>

            <!-- Error state -->
            <tr v-else-if="loadError">
              <td
                colspan="6"
                class="text-center py-6"
              >
                <v-icon
                  color="error"
                  class="mr-2"
                >
                  mdi-alert-circle
                </v-icon>
                <span class="text-error">{{ loadError }}</span>
              </td>
            </tr>

            <!-- Loading state -->
            <tr v-else>
              <td
                colspan="6"
                class="text-center py-6 text-medium-emphasis"
              >
                <v-progress-circular
                  indeterminate
                  size="20"
                  class="mr-2"
                />
                Loading pool rankings…
              </td>
            </tr>
          </tbody>
        </v-table>
      </div>
    </div>

    <template #actions>
      <v-spacer />
      <v-btn
        variant="text"
        min-height="44"
        @click="$emit('update:modelValue', false)"
      >
        Cancel
      </v-btn>
      <v-btn
        color="primary"
        variant="elevated"
        min-height="44"
        :disabled="!canGenerate"
        :loading="isGenerating"
        data-testid="create-knockout-draw"
        @click="generate"
      >
        Create knockout draw
      </v-btn>
    </template>
  </BaseDialog>
</template>

<style scoped>
.draw-preview {
  margin: 0;
  padding-left: 20px;
}
</style>
