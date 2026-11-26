import { computed, ref } from 'vue';
import { useBracketStore } from '@/stores/brackets';
import { useRegistrationStore } from '@/stores/registrations';
import { useTournamentStore } from '@/stores/tournaments';
import { toPoolStoredShapes } from '@/features/brackets/utils/bracketData';
import type {
  Category,
  LevelingMode,
  LevelGenerationConfig,
  Registration,
  Player,
} from '@/types';
import { logger } from '@/utils/logger';
import {
  buildDefaultPoolMappings,
  buildPoolSummaries,
  buildResolvedPoolMatches,
  getDefaultLevelNames,
  getSuggestedGlobalBands,
  rankPools,
  recommendMode,
  type PoolLevelPreview,
  type PoolStoredGroup,
  type PoolStoredMatch,
  type PoolStoredRound,
  type PoolStoredScore,
} from '@courtmastr/domain';

// Pure pool-leveling rules live in @courtmastr/domain (ADR-001 E4); this composable reads the pool stage from the
// API bracket (GET .../bracket) and the registrations and players from their stores.

interface PoolData {
  category: Category;
  registrations: Registration[];
  players: Player[];
  participantById: Map<number, string>;
  groups: PoolStoredGroup[];
  rounds: PoolStoredRound[];
  matches: PoolStoredMatch[];
  scoresByMatchId: Map<string, PoolStoredScore>;
}

async function fetchPoolData(tournamentId: string, categoryId: string): Promise<PoolData> {
  const tournamentStore = useTournamentStore();
  const registrationStore = useRegistrationStore();
  const bracketStore = useBracketStore();

  if (!tournamentStore.categories.some((c) => c.id === categoryId)) await tournamentStore.fetchTournament(tournamentId);
  const category = tournamentStore.categories.find((c) => c.id === categoryId);
  if (!category) throw new Error('Category not found');

  const [bracket] = await Promise.all([
    bracketStore.fetchBracket(tournamentId, categoryId),
    registrationStore.fetchRegistrations(tournamentId),
    registrationStore.fetchPlayers(tournamentId),
  ]);
  const shapes = bracket ? toPoolStoredShapes(bracket, category.poolStageId) : null;
  if (!shapes) throw new Error('Pool stage not found. Generate pool stage first.');

  return {
    category,
    registrations: registrationStore.registrations.filter(
      (r) => r.categoryId === categoryId && (r.status === 'approved' || r.status === 'checked_in'),
    ),
    players: registrationStore.players,
    participantById: shapes.participantById,
    groups: shapes.groups,
    rounds: shapes.rounds,
    matches: shapes.matches,
    scoresByMatchId: shapes.scoresByMatchId,
  };
}

export function usePoolLeveling() {
  const loading = ref(false);
  const error = ref<string | null>(null);
  const preview = ref<PoolLevelPreview | null>(null);

  const hasPendingPoolMatches = computed(() => (preview.value?.pendingMatches || 0) > 0);

  async function generatePreview(
    tournamentId: string,
    categoryId: string,
    levelCount: number
  ): Promise<PoolLevelPreview> {
    loading.value = true;
    error.value = null;

    try {
      const safeLevelCount = Math.min(5, Math.max(2, Math.floor(levelCount)));
      const poolData = await fetchPoolData(tournamentId, categoryId);

      logger.debug('[usePoolLeveling] Pool data fetched:', {
        registrations: poolData.registrations.length,
        participants: poolData.participantById.size,
        matches: poolData.matches.length,
        groups: poolData.groups.length,
        scores: poolData.scoresByMatchId.size,
        poolStageId: poolData.category.poolStageId,
      });

      const { participantById } = poolData;
      const { pools, participantPoolByRegistrationId, poolLabelById } = buildPoolSummaries(
        poolData.matches,
        poolData.rounds,
        poolData.groups,
        participantById
      );

      const { matches: resolvedMatches, pendingMatches } = buildResolvedPoolMatches(
        poolData.matches,
        poolData.scoresByMatchId,
        participantById
      );

      logger.debug('[usePoolLeveling] Pool summaries built:', {
        pools: pools.length,
        mappedParticipants: participantPoolByRegistrationId.size,
        pendingMatches,
        resolvedMatches: resolvedMatches.length,
      });

      const rankedParticipants = rankPools(
        poolData.registrations,
        poolData.players,
        pools,
        participantPoolByRegistrationId,
        resolvedMatches,
        poolLabelById
      );

      const recommendation = recommendMode(pools);
      const suggestedGlobalBands = getSuggestedGlobalBands(rankedParticipants.length, safeLevelCount);
      const levelNames = getDefaultLevelNames(safeLevelCount);
      const levelIds = levelNames.map((_, index) => `level-${index + 1}`);
      const defaultPoolMappings = buildDefaultPoolMappings(pools, levelIds);

      const nextPreview: PoolLevelPreview = {
        pools,
        participants: rankedParticipants,
        recommendedMode: recommendation.mode,
        recommendationReason: recommendation.reason,
        suggestedGlobalBands,
        defaultPoolMappings,
        pendingMatches,
      };

      preview.value = nextPreview;
      return nextPreview;
    } catch (err) {
      logger.error('Error generating pool-level preview:', err);
      error.value = err instanceof Error ? err.message : 'Failed to build level preview';
      throw err;
    } finally {
      loading.value = false;
    }
  }

  function buildDefaultConfig(
    levelCount: number,
    recommendedMode: LevelingMode
  ): Pick<LevelGenerationConfig, 'mode' | 'levelCount' | 'levelNames' | 'recommendedMode'> {
    const safeLevelCount = Math.min(5, Math.max(2, Math.floor(levelCount)));
    return {
      mode: recommendedMode,
      levelCount: safeLevelCount,
      levelNames: getDefaultLevelNames(safeLevelCount),
      recommendedMode,
    };
  }

  return {
    loading,
    error,
    preview,
    hasPendingPoolMatches,
    generatePreview,
    buildDefaultConfig,
  };
}
