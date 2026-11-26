// GET /tournaments/{t}/schedule: planned matches in start order, with the newest schedule version in scope.
import { defineHandler } from '../../context';
import { pageLimit, queryString } from '../../handler-support';
import { getSchedule } from '../../matches/schedule';

export default defineHandler('getSchedule', async (ctx) => {
  const status = queryString(ctx, 'scheduleStatus');
  return getSchedule(ctx, ctx.request.pathParams.tournamentId, {
    categoryId: queryString(ctx, 'categoryId'),
    scheduleStatus: status === 'draft' || status === 'published' ? status : undefined,
    cursor: queryString(ctx, 'cursor'),
    limit: pageLimit(ctx),
  });
});
