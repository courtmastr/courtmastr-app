import { computed, ref, toValue, watch, type MaybeRefOrGetter } from 'vue';
import { useTournamentStore } from '@/stores/tournaments';
import type { Category, LevelDefinition, Match } from '@/types';
import { logger } from '@/utils/logger';

type LevelDefinitionsByCategory = Record<string, LevelDefinition[]>;

export function toReadableLevelLabel(levelId: string): string {
  return levelId
    .replace(/^level-/i, 'Level ')
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (character) => character.toUpperCase());
}

/**
 * True when the match belongs to a pool (round robin group). brackets-manager gives every match a group id,
 * knockout matches included ("0" for the winners bracket), so the group id alone does not mean "pool".
 */
export function isPoolMatch(match: Match, category: Category | undefined): boolean {
  if (match.levelId || match.groupId === undefined || match.groupId === null || match.groupId === '') return false;
  if (!category) return false;
  if (category.format === 'round_robin') return true;
  if (category.format !== 'pool_to_elimination') return false;
  if (category.poolStageId !== undefined && category.poolStageId !== null && match.stageId !== undefined) {
    return String(match.stageId) === String(category.poolStageId);
  }
  if (category.eliminationStageId !== undefined && category.eliminationStageId !== null && match.stageId !== undefined) {
    return String(match.stageId) !== String(category.eliminationStageId);
  }
  return category.poolPhase !== 'elimination';
}

/** Pool letter (A, B, …) from the group's position among the pools of the same category and stage. */
export function resolvePoolLetter(match: Match, matches: Match[]): string {
  const groupIds = [...new Set(
    matches
      .filter((m) => m.categoryId === match.categoryId && m.stageId === match.stageId && m.groupId && !m.levelId)
      .map((m) => String(m.groupId))
  )].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const index = groupIds.indexOf(String(match.groupId));
  return index >= 0 && index < 26 ? String.fromCharCode(65 + index) : String(index + 1);
}

/** Knockout round name counted from the final: "Final", "Semi-final", "Quarter-final", else "Round n". */
export function resolveKnockoutRoundName(match: Match, matches: Match[]): string {
  if (match.bracketPosition?.bracket === 'finals') return 'Grand final';
  if (match.bracketPosition?.bracket === 'losers' || match.isLosersBracket) return `Losers round ${match.round}`;
  const rounds = matches
    .filter((m) => m.categoryId === match.categoryId && m.stageId === match.stageId && m.groupId === match.groupId && !m.levelId)
    .map((m) => m.round);
  const lastRound = rounds.length > 0 ? Math.max(...rounds, match.round) : match.round;
  const fromEnd = lastRound - match.round;
  if (fromEnd === 0 && lastRound > 1) return 'Final';
  if (fromEnd === 1) return 'Semi-final';
  if (fromEnd === 2) return 'Quarter-final';
  return `Round ${match.round}`;
}

export function buildMatchScopeKey(match: Match, category?: Category): string | null {
  if (match.levelId) return `level:${match.categoryId}:${match.levelId}`;
  if (match.groupId && (category === undefined || isPoolMatch(match, category))) return `pool:${match.categoryId}:${match.groupId}`;
  return null;
}

export function resolveLevelLabel(
  categoryId: string,
  levelId: string | undefined,
  levelDefinitionsByCategory: LevelDefinitionsByCategory,
): string | null {
  if (!levelId) return null;

  const levelDefinition = levelDefinitionsByCategory[categoryId]?.find((level) => level.id === levelId);
  return levelDefinition?.name?.trim() || toReadableLevelLabel(levelId);
}

export interface MatchScopeContext {
  /** The match's category: tells pool matches from knockout matches. Without it no pool label is given. */
  category?: Category;
  /** All matches of the tournament (or category): for the pool letter and the knockout round name. */
  matches?: Match[];
}

export function resolveMatchScopeLabel(
  match: Match,
  levelDefinitionsByCategory: LevelDefinitionsByCategory,
  context: MatchScopeContext = {},
): string | null {
  if (match.levelId) {
    return resolveLevelLabel(match.categoryId, match.levelId, levelDefinitionsByCategory);
  }

  const matches = context.matches ?? [match];
  if (isPoolMatch(match, context.category)) {
    return `Pool ${resolvePoolLetter(match, matches)}`;
  }

  // Knockout match: "{Event} · {Round name}" is built by the caller from this round name.
  return context.category ? resolveKnockoutRoundName(match, matches) : null;
}

export function useMatchScopeLabels(
  tournamentId: MaybeRefOrGetter<string>,
  matches: MaybeRefOrGetter<Match[]>,
) {
  const tournamentStore = useTournamentStore();
  const levelDefinitionsByCategory = ref<LevelDefinitionsByCategory>({});
  const loadingCategoryIds = new Set<string>();

  const categoryOf = (match: Match): Category | undefined =>
    tournamentStore.categories.find((category) => category.id === match.categoryId);

  async function ensureCategoryLevels(categoryId: string): Promise<void> {
    if (levelDefinitionsByCategory.value[categoryId] || loadingCategoryIds.has(categoryId)) return;

    loadingCategoryIds.add(categoryId);
    try {
      const levels = await tournamentStore.fetchCategoryLevels(toValue(tournamentId), categoryId);
      levelDefinitionsByCategory.value = {
        ...levelDefinitionsByCategory.value,
        [categoryId]: levels,
      };
    } catch (error) {
      logger.error('Failed to fetch category levels for match scope labels:', error);
    } finally {
      loadingCategoryIds.delete(categoryId);
    }
  }

  watch(
    () => toValue(matches),
    (currentMatches) => {
      const categoryIdsWithLevels = [...new Set(
        currentMatches
          .filter((match) => Boolean(match.levelId))
          .map((match) => match.categoryId),
      )];

      for (const categoryId of categoryIdsWithLevels) {
        void ensureCategoryLevels(categoryId);
      }
    },
    { immediate: true, deep: true },
  );

  const availableScopes = computed(() => {
    const scopeByKey = new Map<string, string>();

    const allMatches = toValue(matches);
    for (const match of allMatches) {
      const category = categoryOf(match);
      const scopeKey = buildMatchScopeKey(match, category ?? undefined);
      if (!scopeKey) continue;
      const scopeLabel = resolveMatchScopeLabel(match, levelDefinitionsByCategory.value, { category, matches: allMatches });
      if (!scopeKey || !scopeLabel) continue;
      scopeByKey.set(scopeKey, scopeLabel);
    }

    return [...scopeByKey.entries()]
      .map(([value, title]) => ({ value, title }))
      .sort((left, right) => left.title.localeCompare(right.title, undefined, { numeric: true }));
  });

  function getLevelLabel(categoryId: string, levelId: string | undefined): string | null {
    return resolveLevelLabel(categoryId, levelId, levelDefinitionsByCategory.value);
  }

  function getMatchScopeLabel(match: Match): string | null {
    return resolveMatchScopeLabel(match, levelDefinitionsByCategory.value, {
      category: categoryOf(match),
      matches: toValue(matches),
    });
  }

  return {
    availableScopes,
    levelDefinitionsByCategory,
    getLevelLabel,
    getMatchScopeLabel,
    buildMatchScopeKey,
  };
}
