// PUT /tournaments/{tournamentId}/categories/{categoryId}/level-assignments/{registrationId}: a manual move,
// refused once the source or target level has a bracket, and while generateLevels holds the levels lease.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { levelsLeaseFree, type LevelAssignmentRecord } from '../../data/repositories/workspace';
import { keys } from '../../data/keys';
import { transaction } from '../../data/transaction';
import { body, json, withIdempotency } from '../../handler-support';
import { errors } from '../../http/problem';
import { assignmentToApi } from '../../matches/level-service';
import { loadCategory } from '../../matches/support';
import { tournamentAudit } from '../../workspace/common';

export default defineHandler('overrideLevelAssignment', async (ctx) => {
  const { tournamentId, categoryId, registrationId } = ctx.request.pathParams;
  const input = body<Schema<'LevelAssignmentOverride'>>(ctx);
  await loadCategory(ctx, tournamentId, categoryId);
  const levels = ctx.deps.repos.levels;
  const current = (await levels.assignments(tournamentId, categoryId)).find((a) => a.registrationId === registrationId);
  if (!current) throw errors.notFound('LEVEL_ASSIGNMENT_NOT_FOUND', 'The registration has no level assignment.');
  const [from, to] = await Promise.all([levels.get(tournamentId, categoryId, current.levelId), levels.get(tournamentId, categoryId, input.levelId)]);
  if (!to) throw errors.notFound('LEVEL_NOT_FOUND', 'Level not found.');
  if (to.stageId || from?.stageId) throw errors.conflict('LEVEL_BRACKET_EXISTS', 'Delete the level bracket before moving registrations.');
  const now = ctx.now.toISOString();
  const next: LevelAssignmentRecord = { ...current, levelId: to.id, levelName: to.name, levelSeed: input.levelSeed ?? null, overridden: true, updatedAt: now };
  const response = json(200, assignmentToApi(next));
  const changed = (): Error => errors.conflict('LEVELS_CHANGED', 'The levels changed concurrently; reload and retry.');
  const tx = transaction(ctx.deps.table)
    .put(levels.assignmentItem(next), { condition: 'updatedAt = :read', values: { ':read': current.updatedAt } }, changed)
    .conditionCheck(keys.category(tournamentId, categoryId), { condition: levelsLeaseFree.condition, names: levelsLeaseFree.names, values: { ':levelsNow': now } }, changed)
    .conditionCheck(levels.levelKey(to), { condition: 'attribute_not_exists(stageId) OR stageId = :none', values: { ':none': null } }, changed)
    .put(
      tournamentAudit(ctx, tournamentId, {
        action: 'level_assignment_override',
        entityType: 'level_assignment',
        entityId: registrationId,
        description: `Moved to ${to.name}`,
        metadata: { fromLevelId: current.levelId, toLevelId: to.id },
      }),
    );
  withIdempotency(ctx, response)(tx);
  await tx.commit();
  return response;
});
