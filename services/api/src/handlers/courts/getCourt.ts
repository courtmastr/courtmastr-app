import { defineHandler } from '../../context';
import { json } from '../../handler-support';
import { errors } from '../../http/problem';
import { courtToApi } from '../../matches/courts';
import { etag, notModified } from '../../middleware/conditional';
import { venueOf } from '../../workspace/venues';

export default defineHandler('getCourt', async (ctx) => {
  const { tournamentId, courtId } = ctx.request.pathParams;
  const venueId = await venueOf(ctx, tournamentId);
  const court = await ctx.deps.repos.courts.get(venueId, courtId);
  if (!court) throw errors.notFound('COURT_NOT_FOUND', 'Court not found.');
  if (notModified(ctx.request, court.ver)) return { status: 304, headers: { etag: etag(court.ver) } };
  return json(200, courtToApi(court, tournamentId), { etag: etag(court.ver) });
});
