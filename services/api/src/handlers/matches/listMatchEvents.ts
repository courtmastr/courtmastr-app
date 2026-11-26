// GET /matches/{m}/events: the match timeline from its audit entries (matches/timeline.ts).
import { defineHandler } from '../../context';
import { json, pageLimit, queryString } from '../../handler-support';
import { listMatchEvents } from '../../matches/timeline';
import { offsetPage } from '../../views/workspace';

export default defineHandler('listMatchEvents', async (ctx) => {
  const events = await listMatchEvents(ctx, ctx.request.pathParams.tournamentId, ctx.request.pathParams.matchId);
  return json(200, offsetPage(events, queryString(ctx, 'cursor'), pageLimit(ctx)));
});
