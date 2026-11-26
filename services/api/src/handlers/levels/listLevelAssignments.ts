// GET /tournaments/{tournamentId}/categories/{categoryId}/level-assignments.
import { defineHandler } from '../../context';
import { json, pageLimit, queryString } from '../../handler-support';
import { assignmentToApi } from '../../matches/level-service';
import { loadCategory } from '../../matches/support';
import { offsetPage } from '../../views/workspace';

export default defineHandler('listLevelAssignments', async (ctx) => {
  const { tournamentId, categoryId } = ctx.request.pathParams;
  await loadCategory(ctx, tournamentId, categoryId);
  const levelId = queryString(ctx, 'levelId');
  const all = (await ctx.deps.repos.levels.assignments(tournamentId, categoryId))
    .filter((a) => (levelId ? a.levelId === levelId : true))
    .sort((a, b) => a.levelName.localeCompare(b.levelName) || (a.levelSeed ?? 9999) - (b.levelSeed ?? 9999) || a.registrationId.localeCompare(b.registrationId));
  const page = offsetPage(all, queryString(ctx, 'cursor'), pageLimit(ctx));
  return json(200, { items: page.items.map(assignmentToApi), nextCursor: page.nextCursor });
});
