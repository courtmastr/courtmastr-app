/**
 * useLeaderboard
 *
 * Generates tournament leaderboards from the API read models (matches, registrations, players, categories).
 * Pure aggregation and tie-break rules live in @courtmastr/domain; API matches already carry the registration
 * ids of both sides, so no bracket join is needed.
 */

import { ref, computed } from 'vue';
import type {
  Registration,
  Player,
  Category,
  Match,
} from '@/types';
import type {
  Leaderboard,
  LeaderboardOptions,
  LeaderboardStage,
  ExportFormat,
  ResolvedMatch,
} from '@/types/leaderboard';
import { exportLeaderboard } from '@/services/leaderboardExport';
import { useMatchStore } from '@/stores/matches';
import { useRegistrationStore } from '@/stores/registrations';
import { useTournamentStore } from '@/stores/tournaments';
import {
  DEFAULT_RANKING_PROGRESSION,
  aggregateStats,
  applyEliminationStatus,
  buildCategorySummaries,
  matchesToResolvedMatches,
  resolveEffectiveRankingConfig,
  resolveRankingPreset,
  selectMatchesForPhaseScope,
  sortWithBWFTiebreaker,
} from '@courtmastr/domain';
import { logger } from '@/utils/logger';

// Pure aggregation / tie-break functions live in @courtmastr/domain (ADR-001 E4).

/** Loads what a leaderboard reads from the stores (over the API) when the caller did not preload it. */
async function loadFromStores(tournamentId: string, categoryId?: string): Promise<PreloadedData> {
  const tournamentStore = useTournamentStore();
  const registrationStore = useRegistrationStore();
  const matchStore = useMatchStore();
  if (tournamentStore.currentTournament?.id !== tournamentId || tournamentStore.categories.length === 0) {
    await tournamentStore.fetchTournament(tournamentId);
  }
  await Promise.all([
    registrationStore.fetchRegistrations(tournamentId),
    registrationStore.fetchPlayers(tournamentId),
    matchStore.fetchMatches(tournamentId, categoryId),
  ]);
  return {
    matches: matchStore.matches,
    registrations: registrationStore.registrations,
    categories: tournamentStore.categories,
    players: registrationStore.players,
  };
}

// ============================================
// Main Generation Function
// ============================================

/**
 * Preloaded data from Pinia stores — avoids duplicate reads when the stores have already fetched the data.
 */
export interface PreloadedData {
  matches: Match[];
  registrations: Registration[];
  categories: Category[];
  players: Player[];
}

/**
 * Generate a complete leaderboard for a tournament or single category.
 *
 * @param tournamentId  Tournament Firestore ID
 * @param categoryId    If provided, generates a per-category leaderboard
 * @param options       Optional filters (includeEliminated, minimumMatches, categoryIds)
 * @param preloaded     When provided, uses this data instead of loading the stores
 */
export async function generateLeaderboard(
  tournamentId: string,
  categoryId?: string,
  options?: LeaderboardOptions,
  preloaded?: PreloadedData
): Promise<Leaderboard> {
  const phaseScope = options?.phaseScope ?? (categoryId ? 'category' : 'tournament');
  const rankingPreset = resolveRankingPreset(options?.rankingPreset);
  const progressionMode = options?.progressionMode ?? DEFAULT_RANKING_PROGRESSION;
  const data = preloaded ?? (await loadFromStores(tournamentId, categoryId));

  const allCategories: Category[] = data.categories;
  const players: Player[] = data.players;
  const scopeCategoryIds = categoryId ? [categoryId] : (options?.categoryIds ?? allCategories.map((c) => c.id));

  const scopedMatches = selectMatchesForPhaseScope(
    data.matches.filter((m) => scopeCategoryIds.includes(m.categoryId)),
    allCategories,
    phaseScope,
    categoryId,
    progressionMode
  );
  const allMatches: ResolvedMatch[] = matchesToResolvedMatches(scopedMatches, logger);
  const allRegistrations: Registration[] = data.registrations.filter(
    (r) => scopeCategoryIds.includes(r.categoryId) && ['approved', 'checked_in'].includes(r.status)
  );

  const categoryMap = new Map(allCategories.map((c) => [c.id, c]));

  const targetCategoryIds = categoryId
    ? [categoryId]
    : (options?.categoryIds ?? allCategories.map((c) => c.id));

  const statsMap = aggregateStats(
    allRegistrations,
    allMatches,
    categoryMap,
    players,
    rankingPreset.points,
    logger
  );

  // Apply elimination status per category format
  for (const catId of targetCategoryIds) {
    const category = categoryMap.get(catId);
    if (!category) continue;
    const catMatches = allMatches.filter((m) => m.categoryId === catId);
    applyEliminationStatus(statsMap, catMatches, category.format ?? 'single_elimination');
  }

  // Apply option filters
  const allEntries = [...statsMap.values()];
  let entries = allEntries;
  if (options?.includeEliminated === false) {
    entries = entries.filter((e) => !e.eliminated);
  }
  if (options?.minimumMatches) {
    entries = entries.filter((e) => e.matchesPlayed >= options.minimumMatches!);
  }

  const { sorted, resolutions } = sortWithBWFTiebreaker(entries, allMatches, rankingPreset);
  const categories = categoryId
    ? undefined
    : buildCategorySummaries(targetCategoryIds, categoryMap, allEntries, allMatches);

  return {
    scope: categoryId ? 'category' : 'tournament',
    phaseScope,
    rankingPreset: rankingPreset.id,
    progressionMode,
    tournamentId,
    categoryId,
    generatedAt: new Date(),
    entries: sorted,
    totalMatches: allMatches.length,
    completedMatches: allMatches.length,
    totalParticipants: sorted.length,
    activeParticipants: sorted.filter((e) => !e.eliminated).length,
    eliminatedParticipants: sorted.filter((e) => e.eliminated).length,
    categories,
    tiebreakerResolutions: resolutions,
  };
}

// ============================================
// Vue Composable
// ============================================

export function useLeaderboard() {
  const matchStore = useMatchStore();
  const registrationStore = useRegistrationStore();
  const tournamentStore = useTournamentStore();

  const leaderboard = ref<Leaderboard | null>(null);
  const stage = ref<LeaderboardStage>('idle');
  const error = ref<string | null>(null);
  const options = ref<LeaderboardOptions>({});

  const filteredEntries = computed(() => {
    if (!leaderboard.value) return [];
    let entries = leaderboard.value.entries;
    if (options.value.includeEliminated === false) {
      entries = entries.filter((e) => !e.eliminated);
    }
    if (options.value.minimumMatches) {
      entries = entries.filter(
        (e) => e.matchesPlayed >= options.value.minimumMatches!
      );
    }
    return entries;
  });

  const topThree = computed(() => leaderboard.value?.entries.slice(0, 3) ?? []);
  const currentLeader = computed(() => leaderboard.value?.entries[0] ?? null);
  const categories = computed(() => leaderboard.value?.categories ?? []);

  async function generate(
    tournamentId: string,
    categoryId?: string,
    opts?: LeaderboardOptions
  ): Promise<void> {
    stage.value = 'fetching';
    error.value = null;
    try {
      // 1. Ensure categories are loaded first — needed for the per-category match fetch loop below
      if (tournamentStore.categories.length === 0 || !tournamentStore.currentTournament) {
        await tournamentStore.fetchTournament(tournamentId);
      }

      // 2. Load registrations + players in parallel (no match-store race condition here)
      await Promise.all([
        registrationStore.fetchRegistrations(tournamentId),
        registrationStore.fetchPlayers(tournamentId),
      ]);

      // 3. Fetch matches using the same per-category path as SmartBracketView.
      //    A tournament-wide single fetch (fetchMatches with no categoryId) does a full
      //    matches.value replace and can lose participant ID resolution for
      //    pool_to_elimination categories (participant sub-collection lookup fails → all
      //    participant IDs come back undefined → matchesToResolvedMatches drops every match).
      //    Per-category fetches safely merge into the store via the otherMatches merge path.
      if (categoryId) {
        await matchStore.fetchMatches(tournamentId, categoryId);
      } else {
        for (const category of tournamentStore.categories) {
          await matchStore.fetchMatches(tournamentId, category.id);
        }
      }

      const selectedCategory = categoryId
        ? tournamentStore.categories.find((category) => category.id === categoryId)
        : undefined;
      const effectiveRankingConfig = resolveEffectiveRankingConfig(
        tournamentStore.currentTournament?.settings ?? {},
        selectedCategory ?? {}
      );

      const mergedOptions: LeaderboardOptions = {
        ...opts,
        rankingPreset: opts?.rankingPreset ?? effectiveRankingConfig.preset,
        progressionMode: opts?.progressionMode ?? effectiveRankingConfig.progressionMode,
      };

      stage.value = 'calculating';

      const result = await generateLeaderboard(
        tournamentId,
        categoryId,
        mergedOptions,
        {
          matches: matchStore.matches,
          registrations: registrationStore.registrations,
          categories: tournamentStore.categories,
          players: registrationStore.players,
        }
      );

      stage.value = 'sorting';
      leaderboard.value = result;
      stage.value = 'done';
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Failed to generate leaderboard';
      stage.value = 'error';
    }
  }

  async function refresh(): Promise<void> {
    if (!leaderboard.value) return;
    const { tournamentId, categoryId } = leaderboard.value;
    await generate(tournamentId, categoryId);
  }

  function applyFilters(newOptions: LeaderboardOptions): void {
    options.value = newOptions;
  }

  async function exportData(format: ExportFormat, filename?: string): Promise<void> {
    if (!leaderboard.value) return;
    await exportLeaderboard(leaderboard.value, { format, filename });
  }

  function clear(): void {
    leaderboard.value = null;
    stage.value = 'idle';
    error.value = null;
    options.value = {};
  }

  return {
    leaderboard,
    stage,
    error,
    filteredEntries,
    topThree,
    currentLeader,
    categories,
    generate,
    refresh,
    applyFilters,
    exportData,
    clear,
  };
}
