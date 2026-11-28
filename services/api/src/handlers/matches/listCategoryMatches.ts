import { defineHandler } from '../../context';
import { json, pageLimit, queryList, queryString } from '../../handler-support';
import { listMatchStates, matchPage } from '../../matches/match-list';
import { loadCategory } from '../../matches/support';
import { matchParticipantNames } from '../../workspace/stats';

export default defineHandler('listCategoryMatches', async (ctx) => {
  const { tournamentId, categoryId } = ctx.request.pathParams;
  await loadCategory(ctx, tournamentId, categoryId);
  const states = await listMatchStates(ctx, tournamentId, { categoryId, levelId: queryString(ctx, 'levelId'), status: queryList(ctx, 'status') });
  return json(200, matchPage(states, queryString(ctx, 'cursor'), pageLimit(ctx), await matchParticipantNames(ctx, tournamentId, states)));
});
