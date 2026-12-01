// DELETE /tournaments/{t}/schedule: clears planned slots of open matches (drafts only unless includePublished).
import { defineHandler } from '../../context';
import { queryFlag, queryString } from '../../handler-support';
import { clearSchedule } from '../../schedule/legacy';

export default defineHandler('clearSchedule', async (ctx) =>
  clearSchedule(ctx, ctx.request.pathParams.tournamentId, { categoryId: queryString(ctx, 'categoryId'), includePublished: queryFlag(ctx, 'includePublished') }),
);
