import { defineHandler } from '../../context';
import { json } from '../../handler-support';
import { errors } from '../../http/problem';
import { courtToApi } from '../../matches/courts';
import { etag, notModified } from '../../middleware/conditional';

export default defineHandler('getCourt', async (ctx) => {
  const { tournamentId, courtId } = ctx.request.pathParams;
  const court = await ctx.deps.repos.courts.get(tournamentId, courtId);
  if (!court) throw errors.notFound('COURT_NOT_FOUND', 'Court not found.');
  if (notModified(ctx.request, court.ver)) return { status: 304, headers: { etag: etag(court.ver) } };
  return json(200, courtToApi(court), { etag: etag(court.ver) });
});
