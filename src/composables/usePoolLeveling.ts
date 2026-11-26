import { computed, ref } from 'vue';
import {
  db,
  doc,
  getDoc,
  getDocs,
  collection,
  query,
  where,
} from '@/services/firebase';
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

// Pure pool-leveling rules live in @courtmastr/domain (ADR-001 E4); this composable keeps the Firestore fetch.
type StoredRound = PoolStoredRound;
type StoredGroup = PoolStoredGroup;
type StoredMatch = PoolStoredMatch;
type StoredScore = PoolStoredScore;

interface StoredStage {
  id: number | string;
  type?: 'single_elimination' | 'double_elimination' | 'round_robin';
}

interface StoredParticipant {
  id: number;
  name: string; // registrationId
}

interface PoolData {
  category: Category;
  registrations: Registration[];
  players: Player[];
  participants: StoredParticipant[];
  groups: StoredGroup[];
  rounds: StoredRound[];
  matches: StoredMatch[];
  scoresByMatchId: Map<string, StoredScore>;
}

function asArray<T>(value: T[] | null): T[] {
  return Array.isArray(value) ? value : [];
}

async function fetchPoolData(tournamentId: string, categoryId: string): Promise<PoolData> {
  const categoryDoc = await getDoc(doc(db, 'tournaments', tournamentId, 'categories', categoryId));
  if (!categoryDoc.exists()) {
    throw new Error('Category not found');
  }

  const category = {
    ...(categoryDoc.data() as Omit<Category, 'id'>),
    id: categoryDoc.id,
  } as Category;

  const [registrationSnap, playerSnap, stageSnap, participantSnap, matchSnap, roundSnap, groupSnap, scoreSnap] =
    await Promise.all([
      getDocs(
        query(
          collection(db, 'tournaments', tournamentId, 'registrations'),
          where('categoryId', '==', categoryId),
          where('status', 'in', ['approved', 'checked_in'])
        )
      ),
      getDocs(collection(db, 'tournaments', tournamentId, 'players')),
      getDocs(collection(db, 'tournaments', tournamentId, 'categories', categoryId, 'stage')),
      getDocs(collection(db, 'tournaments', tournamentId, 'categories', categoryId, 'participant')),
      getDocs(collection(db, 'tournaments', tournamentId, 'categories', categoryId, 'match')),
      getDocs(collection(db, 'tournaments', tournamentId, 'categories', categoryId, 'round')),
      getDocs(collection(db, 'tournaments', tournamentId, 'categories', categoryId, 'group')),
      getDocs(collection(db, 'tournaments', tournamentId, 'categories', categoryId, 'match_scores')),
    ]);

  const stages = stageSnap.docs.map((docSnap) => ({
    ...(docSnap.data() as Omit<StoredStage, 'id'>),
    id: docSnap.id,
  })) as StoredStage[];

  const poolStage = category.poolStageId !== null && category.poolStageId !== undefined
    ? stages.find((stage) => Number(stage.id) === Number(category.poolStageId))
    : stages.find((stage) => stage.type === 'round_robin');

  if (!poolStage) {
    throw new Error('Pool stage not found. Generate pool stage first.');
  }

  const poolStageId = Number(poolStage.id);
  const matches = asArray(matchSnap.docs.map((docSnap) => ({
    ...(docSnap.data() as Omit<StoredMatch, 'id'>),
    id: docSnap.id,
  }) as StoredMatch)).filter((match) => Number(match.stage_id) === poolStageId);

  const rounds = asArray(roundSnap.docs.map((docSnap) => ({
    ...(docSnap.data() as Omit<StoredRound, 'id'>),
    id: docSnap.id,
  }) as StoredRound)).filter((round) => Number((round as { stage_id?: number | string }).stage_id ?? poolStageId) === poolStageId);

  const groups = asArray(groupSnap.docs.map((docSnap) => ({
    ...(docSnap.data() as Omit<StoredGroup, 'id'>),
    id: docSnap.id,
  }) as StoredGroup)).filter((group) => Number((group as { stage_id?: number | string }).stage_id ?? poolStageId) === poolStageId);

  return {
    category,
    registrations: registrationSnap.docs.map((docSnap) => ({
      ...(docSnap.data() as Omit<Registration, 'id'>),
      id: docSnap.id,
    })) as Registration[],
    players: playerSnap.docs.map((docSnap) => ({
      ...(docSnap.data() as Omit<Player, 'id'>),
      id: docSnap.id,
    })) as Player[],
    participants: participantSnap.docs.map((docSnap) => ({
      ...(docSnap.data() as Omit<StoredParticipant, 'id'>),
      id: Number((docSnap.data() as { id?: number | string }).id ?? docSnap.id),
    })) as StoredParticipant[],
    groups,
    rounds,
    matches,
    scoresByMatchId: new Map<string, StoredScore>(
      scoreSnap.docs.map((docSnap) => [
        docSnap.id,
        { ...(docSnap.data() as Omit<StoredScore, 'id'>), id: docSnap.id },
      ])
    ),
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
        participants: poolData.participants.length,
        matches: poolData.matches.length,
        groups: poolData.groups.length,
        scores: poolData.scoresByMatchId.size,
        poolStageId: poolData.category.poolStageId,
      });

      const participantById = new Map<number, string>(
        poolData.participants.map((participant) => [participant.id, participant.name])
      );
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
