import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { json, pageLimit, queryString } from '../../handler-support';
import { courtToApi } from '../../matches/courts';
import { loadTournament } from '../../matches/support';
import { offsetPage } from '../../views/workspace';

export default defineHandler('listCourts', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  await loadTournament(ctx, tournamentId);
  const courts = (await ctx.deps.repos.courts.list(tournamentId)).sort((a, b) => a.number - b.number || a.id.localeCompare(b.id));
  const page = offsetPage(courts, queryString(ctx, 'cursor'), pageLimit(ctx));
  const result: Schema<'CourtPage'> = { items: page.items.map(courtToApi), nextCursor: page.nextCursor };
  return json(200, result);
});
