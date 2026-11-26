import { defineHandler } from '../../context';
import { json } from '../../handler-support';
import { loadCategory } from '../../matches/support';
import { levelToApi } from '../../matches/level-service';

export default defineHandler('listLevels', async (ctx) => {
  const { tournamentId, categoryId } = ctx.request.pathParams;
  await loadCategory(ctx, tournamentId, categoryId);
  const levels = await ctx.deps.repos.levels.list(tournamentId, categoryId);
  return json(200, levels.sort((a, b) => a.order - b.order).map(levelToApi));
});
