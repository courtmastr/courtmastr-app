// GET /tournaments/{t}/tbd-schedule: placeholder rows ordered by start time.
import { defineHandler } from '../../context';
import { json, pageLimit, queryString } from '../../handler-support';
import { loadTournament } from '../../matches/support';
import { offsetPage } from '../../views/workspace';
import { listTbdEntries, tbdToApi } from '../../workspace/tbd-schedule';

export default defineHandler('listTbdSchedule', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  await loadTournament(ctx, tournamentId);
  const page = offsetPage(await listTbdEntries(ctx, tournamentId), queryString(ctx, 'cursor'), pageLimit(ctx));
  return json(200, { items: page.items.map(tbdToApi), nextCursor: page.nextCursor });
});
