import { defineHandler } from '../../context';
import { json } from '../../handler-support';
import { errors } from '../../http/problem';
import { etag, notModified } from '../../middleware/conditional';
import { tournamentToApi } from '../../serializers';

export default defineHandler('getTournament', async (ctx) => {
  const tournament = await ctx.deps.repos.tournaments.get(ctx.request.pathParams.tournamentId);
  if (!tournament) throw errors.notFound('TOURNAMENT_NOT_FOUND', 'Tournament not found.');
  if (notModified(ctx.request, tournament.ver)) return { status: 304, headers: { etag: etag(tournament.ver) } };
  return json(200, tournamentToApi(tournament), { etag: etag(tournament.ver) });
});
