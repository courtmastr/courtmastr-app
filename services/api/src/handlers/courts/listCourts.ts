import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { json, pageLimit, queryString } from '../../handler-support';
import { courtToApi } from '../../matches/courts';
import { offsetPage } from '../../views/workspace';
import { venueOf } from '../../workspace/venues';

export default defineHandler('listCourts', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  const venueId = await venueOf(ctx, tournamentId);
  const courts = (await ctx.deps.repos.courts.list(venueId)).sort((a, b) => a.number - b.number || a.id.localeCompare(b.id));
  const page = offsetPage(courts, queryString(ctx, 'cursor'), pageLimit(ctx));
  const result: Schema<'CourtPage'> = { items: page.items.map((c) => courtToApi(c, tournamentId)), nextCursor: page.nextCursor };
  return json(200, result);
});
