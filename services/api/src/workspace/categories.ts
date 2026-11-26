// Category commands of E5: allow-listed update (format and pool settings frozen once a bracket exists), the
// check-in window, and delete (bracket first, then the category's registrations, links and level items).
import type { RequestContext } from '../context';
import { keys } from '../data/keys';
import type { CategoryRecord } from '../data/repositories';
import { errors } from '../http/problem';

export const CATEGORY_UPDATE_FIELDS = [
  'name',
  'type',
  'gender',
  'ageGroup',
  'format',
  'maxParticipants',
  'minParticipants',
  'minGamesGuaranteed',
  'seedingEnabled',
  'scoringOverrideEnabled',
  'scoringConfig',
  'eliminationScoringEnabled',
  'eliminationScoringConfig',
  'poolGroupCount',
  'poolQualifiersPerGroup',
  'qualifierCount',
  'qualifierCutMode',
  'teamsPerPool',
  'poolSeedingMethod',
  'levelingEnabled',
  'rankingPresetOverride',
  'progressionModeOverride',
  'order',
  'status',
] as const;

/** Fields that shape the bracket: frozen while one exists (409 BRACKET_EXISTS). */
export const BRACKET_SHAPE_FIELDS = new Set<string>(['type', 'format', 'poolGroupCount', 'poolQualifiersPerGroup', 'teamsPerPool', 'poolSeedingMethod', 'seedingEnabled', 'levelingEnabled']);

export const hasBracket = (c: CategoryRecord): boolean => Boolean(c.stageId || c.poolStageId || c.eliminationStageId);

export const categoryNotFound = (): Error => errors.notFound('CATEGORY_NOT_FOUND', 'Category not found.');

/** Deletes the category's registrations (with RegLinks and check-ins) and level items after the category is gone. */
export const purgeCategoryItems = async (ctx: RequestContext, tournamentId: string, categoryId: string): Promise<number> => {
  const partition = keys.tournamentPartition(tournamentId);
  const registrations = await ctx.deps.repos.registrations.listByCategory(tournamentId, categoryId);
  const regIds = new Set(registrations.map((r) => r.id));
  const all = await ctx.deps.table.queryAll({ KeyConditionExpression: 'PK = :pk', ExpressionAttributeValues: { ':pk': partition }, ConsistentRead: true });
  const doomed = all.filter((item) => {
    const sk = String(item.SK);
    if (sk.startsWith(keys.registrationPrefix)) return regIds.has(sk.slice(keys.registrationPrefix.length));
    if (sk.startsWith('REGLINK#') || sk.startsWith(keys.checkInPrefix)) return regIds.has(String(item.registrationId ?? ''));
    return sk.startsWith(keys.levelPrefix(categoryId)) || sk.startsWith(keys.levelAssignmentPrefix(categoryId)) || sk === keys.levelConfig(tournamentId, categoryId).SK;
  });
  for (const item of doomed) await ctx.deps.table.delete({ Key: { PK: item.PK, SK: item.SK } });
  return doomed.length;
};
