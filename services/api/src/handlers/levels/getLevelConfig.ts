// GET /tournaments/{tournamentId}/categories/{categoryId}/level-config: the saved level generation config.
import { defineHandler } from '../../context';
import { json } from '../../handler-support';
import { errors } from '../../http/problem';
import { loadCategory } from '../../matches/support';
import { defined } from '../../workspace/common';

export default defineHandler('getLevelConfig', async (ctx) => {
  const { tournamentId, categoryId } = ctx.request.pathParams;
  await loadCategory(ctx, tournamentId, categoryId);
  const config = await ctx.deps.repos.levels.config(tournamentId, categoryId);
  if (!config) throw errors.notFound('LEVEL_CONFIG_NOT_FOUND', 'Levels have not been configured for this category.');
  return json(
    200,
    defined({
      mode: config.mode,
      levelCount: config.levelCount,
      levelNames: config.levelNames,
      recommendedMode: config.recommendedMode,
      poolMappings: config.poolMappings,
      globalBands: config.globalBands,
      createdBy: config.createdBy,
      createdAt: config.createdAt,
      updatedAt: config.updatedAt,
    }),
  );
});
