// GET /tournaments/{tournamentId}/activities (AP14): the server-written activity feed, newest first.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import { json, pageLimit, queryString } from '../../handler-support';
import { loadTournament } from '../../matches/support';
import { activityToApi, logPage } from '../../workspace/feeds';

export default defineHandler('listActivities', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  await loadTournament(ctx, tournamentId);
  const page = await logPage(ctx, tournamentId, keys.activityPrefix, { limit: pageLimit(ctx), cursor: queryString(ctx, 'cursor') });
  const result: Schema<'TournamentActivityPage'> = { items: page.items.map(activityToApi), nextCursor: page.nextCursor };
  return json(200, result);
});
