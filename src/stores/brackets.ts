// Bracket Store - bracket, pool and level generation over the API (E8, ARCH-02/04).
// brackets-manager runs only on the server (through its DynamoDB unit-of-work adapter); the SPA asks for a
// generation, a pool cut or level brackets, then reads the result back with GET .../bracket. Audit entries are
// written by the server in the same transaction.
import { defineStore } from 'pinia';
import { ref } from 'vue';
import { useMatchStore } from '@/stores/matches';
import { useTournamentStore } from '@/stores/tournaments';
import { api, call, isApiErrorWith, newIdempotencyKey, type Schema } from '@/services/api';
import type { LevelEliminationFormat, LevelingMode, QualifierCutMode } from '@/types';
import type { ApiBracket } from '@/features/brackets/utils/bracketData';
import { logger } from '@/utils/logger';

export interface GenerationResult {
  readonly success: boolean;
  readonly matchCount: number;
}

export interface CategoryLevelsPayload {
  mode: LevelingMode;
  recommendedMode: LevelingMode;
  levelNames: string[];
  eliminationFormats: LevelEliminationFormat[];
  assignments: Array<{
    registrationId: string;
    levelIndex: number;
    participantName: string;
    poolId: string;
    poolLabel: string;
    poolRank: number;
    globalRank: number;
    overridden: boolean;
  }>;
  globalBands?: number[];
  poolMappings?: Array<{ poolId: string; rank1LevelId: string; rank2LevelId: string; rank3PlusLevelId: string }>;
}

const bracketKey = (categoryId: string, levelId?: string | null): string => `${categoryId}:${levelId ?? ''}`;

export const useBracketStore = defineStore('brackets', () => {
  const matchStore = useMatchStore();
  const brackets = ref<Record<string, ApiBracket>>({});
  const loading = ref(false);
  const error = ref<string | null>(null);

  const remember = (bracket: ApiBracket | undefined): number => {
    if (!bracket || !Array.isArray(bracket.matches)) return 0;
    brackets.value = { ...brackets.value, [bracketKey(bracket.categoryId, bracket.levelId)]: bracket };
    bracket.matches.forEach((m) => matchStore.applyServerMatch(m));
    return bracket.matches.length;
  };

  /** After a generation the category's stage ids and pool phase changed: reload categories and matches. */
  const refreshAfter = async (tournamentId: string, categoryId: string): Promise<void> => {
    const tournamentStore = useTournamentStore();
    await Promise.all([
      tournamentStore.fetchTournament(tournamentId).catch((err: unknown) => logger.warn('Category refresh after bracket change failed', err)),
      matchStore.fetchMatches(tournamentId, categoryId),
    ]);
  };

  const run = async <T>(label: string, task: () => Promise<T>): Promise<T> => {
    loading.value = true;
    error.value = null;
    try {
      return await task();
    } catch (err) {
      logger.error(`Error: ${label}`, err);
      error.value = err instanceof Error ? err.message : label;
      throw err;
    } finally {
      loading.value = false;
    }
  };

  /** GET .../bracket (or the level bracket). Null when nothing has been generated yet. */
  async function fetchBracket(tournamentId: string, categoryId: string, levelId?: string | null): Promise<ApiBracket | null> {
    try {
      const bracket = levelId
        ? await call(
            api.GET('/tournaments/{tournamentId}/categories/{categoryId}/levels/{levelId}/bracket', { params: { path: { tournamentId, categoryId, levelId } } }),
            { quietStatuses: [404] },
          )
        : await call(api.GET('/tournaments/{tournamentId}/categories/{categoryId}/bracket', { params: { path: { tournamentId, categoryId } } }), {
            quietStatuses: [404],
          });
      remember(bracket);
      return bracket;
    } catch (err) {
      if (isApiErrorWith(err, { status: 404 })) {
        const next = { ...brackets.value };
        delete next[bracketKey(categoryId, levelId)];
        brackets.value = next;
        return null;
      }
      throw err;
    }
  }

  const getBracket = (categoryId: string, levelId?: string | null): ApiBracket | undefined => brackets.value[bracketKey(categoryId, levelId)];

  async function generateBracket(
    tournamentId: string,
    categoryId: string,
    options: Schema<'BracketGenerationRequest'> & { grandFinal?: 'simple' | 'double' | 'none'; consolationFinal?: boolean } = {},
  ): Promise<GenerationResult> {
    const { grandFinal: _grandFinal, consolationFinal: _consolationFinal, ...body } = options;
    return run('Failed to generate bracket', async () => {
      const bracket = await call(
        api.POST('/tournaments/{tournamentId}/categories/{categoryId}/bracket', {
          params: { path: { tournamentId, categoryId }, header: { 'Idempotency-Key': newIdempotencyKey() } },
          body,
        }),
        { toast: 'Failed to generate bracket' },
      );
      const matchCount = remember(bracket as ApiBracket);
      await refreshAfter(tournamentId, categoryId);
      return { success: true, matchCount };
    });
  }

  async function deleteBracket(tournamentId: string, categoryId: string, force = false): Promise<void> {
    await call(
      api.DELETE('/tournaments/{tournamentId}/categories/{categoryId}/bracket', {
        params: { path: { tournamentId, categoryId }, query: force ? { force: true } : {}, header: { 'Idempotency-Key': newIdempotencyKey() } },
      }),
      { toast: 'Failed to delete bracket' },
    );
    const next = { ...brackets.value };
    delete next[bracketKey(categoryId)];
    brackets.value = next;
  }

  async function regenerateBracket(
    tournamentId: string,
    categoryId: string,
    options: { grandFinal?: 'simple' | 'double' | 'none'; consolationFinal?: boolean } = {},
  ): Promise<GenerationResult> {
    await run('Failed to delete bracket', () => deleteBracket(tournamentId, categoryId, true));
    return generateBracket(tournamentId, categoryId, options);
  }

  async function regeneratePools(tournamentId: string, categoryId: string): Promise<GenerationResult> {
    return run('Failed to regenerate pools', async () => {
      const bracket = await call(
        api.POST('/tournaments/{tournamentId}/categories/{categoryId}/bracket/pools/regenerate', {
          params: { path: { tournamentId, categoryId }, header: { 'Idempotency-Key': newIdempotencyKey() } },
          body: {},
        }),
        { toast: 'Failed to regenerate pools' },
      );
      const matchCount = remember(bracket);
      await refreshAfter(tournamentId, categoryId);
      return { success: true, matchCount };
    });
  }

  async function previewPoolCut(
    tournamentId: string,
    categoryId: string,
    options: { mode?: QualifierCutMode; count?: number; perPool?: number } = {},
  ): Promise<Schema<'PoolCutPreview'>> {
    return call(
      api.GET('/tournaments/{tournamentId}/categories/{categoryId}/pool-cut', {
        params: { path: { tournamentId, categoryId }, query: { ...options } },
      }),
      { toast: 'Failed to preview the pool cut' },
    );
  }

  /**
   * Generates the elimination stage from the pool results. The server applies the cut; the director's manual
   * changes to the qualifier list are sent as includes and excludes on top of it.
   */
  async function generatePoolEliminationBracket(
    tournamentId: string,
    categoryId: string,
    options: {
      consolationFinal?: boolean;
      advancingRegistrationIds: string[];
      eliminationFormat?: LevelEliminationFormat;
      qualifierCount?: number;
      qualifierCutMode?: QualifierCutMode;
      qualifiersPerPool?: number;
      allowIncompletePools?: boolean;
      /** How each unbreakable qualifier tie of the preview was settled (PD-3). */
      tieResolutions?: Schema<'PoolTieResolution'>[];
    },
  ): Promise<GenerationResult> {
    return run('Failed to generate elimination stage', async () => {
      if (options.advancingRegistrationIds.length < 2) throw new Error('Pool qualifier order is required to generate elimination stage.');
      const mode: QualifierCutMode = options.qualifierCutMode ?? 'global_top_n';
      const count = options.qualifierCount ?? options.advancingRegistrationIds.length;
      const preview = await previewPoolCut(tournamentId, categoryId, {
        mode,
        ...(mode === 'top_n_per_pool' ? { perPool: options.qualifiersPerPool ?? 1 } : { count }),
      });
      const cut = new Set(preview.qualifiedRegistrationIds);
      const wanted = new Set(options.advancingRegistrationIds);
      const includeRegistrationIds = options.advancingRegistrationIds.filter((id) => !cut.has(id));
      const excludeRegistrationIds = preview.qualifiedRegistrationIds.filter((id) => !wanted.has(id));
      const bracket = await call(
        api.POST('/tournaments/{tournamentId}/categories/{categoryId}/elimination', {
          params: { path: { tournamentId, categoryId }, header: { 'Idempotency-Key': newIdempotencyKey() } },
          body: {
            qualifierCutMode: mode,
            ...(mode === 'top_n_per_pool' ? { qualifiersPerPool: options.qualifiersPerPool ?? 1 } : { qualifierCount: Math.max(2, count) }),
            ...(options.eliminationFormat ? { eliminationFormat: options.eliminationFormat } : {}),
            ...(includeRegistrationIds.length > 0 ? { includeRegistrationIds } : {}),
            ...(excludeRegistrationIds.length > 0 ? { excludeRegistrationIds } : {}),
            allowIncompletePools: options.allowIncompletePools === true,
            ...(options.tieResolutions && options.tieResolutions.length > 0 ? { tieResolutions: options.tieResolutions } : {}),
          },
        }),
        { toast: 'Failed to generate elimination stage' },
      );
      const matchCount = remember(bracket as ApiBracket);
      await refreshAfter(tournamentId, categoryId);
      return { success: true, matchCount };
    });
  }

  /**
   * Splits a pool category into levels (server-side ranking and assignment), applies the director's manual
   * overrides, then generates one elimination bracket per level with at least two participants.
   */
  async function generateCategoryLevels(tournamentId: string, categoryId: string, payload: CategoryLevelsPayload): Promise<{ success: boolean; levelsGenerated: number }> {
    return run('Failed to generate levels', async () => {
      const levelNames = payload.levelNames.map((name) => name.trim()).filter((name) => name.length > 0);
      if (levelNames.length < 2 || levelNames.length > 5) throw new Error('Level count must be between 2 and 5');
      const plan = await call(
        api.POST('/tournaments/{tournamentId}/categories/{categoryId}/levels', {
          params: { path: { tournamentId, categoryId }, header: { 'Idempotency-Key': newIdempotencyKey() } },
          body: {
            mode: payload.mode,
            dryRun: false,
            levelCount: levelNames.length,
            levelNames,
            eliminationFormats: levelNames.map((_, i) => payload.eliminationFormats[i] ?? 'single_elimination'),
            ...(payload.poolMappings && payload.poolMappings.length > 0 ? { poolMappings: payload.poolMappings } : {}),
            ...(payload.globalBands && payload.globalBands.length > 0 ? { globalBands: payload.globalBands } : {}),
          },
        }),
        { toast: 'Failed to generate levels' },
      );
      const levels = [...plan.levels].sort((a, b) => a.order - b.order);
      const assigned = new Map(plan.assignments.map((a) => [a.registrationId, a.levelId]));
      // Manual overrides: rows the director moved to another level than the server's ranking put them in.
      for (const row of payload.assignments) {
        const level = levels[row.levelIndex];
        if (!level || assigned.get(row.registrationId) === level.id) continue;
        if (!row.overridden && assigned.has(row.registrationId)) continue;
        await call(
          api.PUT('/tournaments/{tournamentId}/categories/{categoryId}/level-assignments/{registrationId}', {
            params: { path: { tournamentId, categoryId, registrationId: row.registrationId }, header: { 'Idempotency-Key': newIdempotencyKey() } },
            body: { levelId: level.id },
          }),
          { toast: `Failed to move ${row.participantName}` },
        );
        assigned.set(row.registrationId, level.id);
      }
      const rankOf = new Map(payload.assignments.map((a) => [a.registrationId, a.globalRank]));
      let generated = 0;
      for (const level of levels) {
        const registrationIds = [...assigned.entries()]
          .filter(([, levelId]) => levelId === level.id)
          .map(([registrationId]) => registrationId)
          .sort((a, b) => (rankOf.get(a) ?? Number.MAX_SAFE_INTEGER) - (rankOf.get(b) ?? Number.MAX_SAFE_INTEGER));
        if (registrationIds.length < 2) continue;
        const bracket = await call(
          api.POST('/tournaments/{tournamentId}/categories/{categoryId}/levels/{levelId}/bracket', {
            params: { path: { tournamentId, categoryId, levelId: level.id }, header: { 'Idempotency-Key': newIdempotencyKey() } },
            body: { registrationIds, seedingEnabled: true },
          }),
          { toast: `Failed to generate the ${level.name} bracket` },
        );
        remember(bracket as ApiBracket);
        generated += 1;
      }
      await refreshAfter(tournamentId, categoryId);
      return { success: true, levelsGenerated: generated > 0 ? levels.length : 0 };
    });
  }

  return {
    brackets,
    loading,
    error,
    fetchBracket,
    getBracket,
    generateBracket,
    deleteBracket,
    regenerateBracket,
    regeneratePools,
    previewPoolCut,
    generatePoolEliminationBracket,
    generateCategoryLevels,
  };
});
