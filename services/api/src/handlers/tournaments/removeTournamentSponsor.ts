// DELETE /tournaments/{tournamentId}/sponsors/{sponsorId}.
import { defineHandler } from '../../context';
import { json } from '../../handler-support';
import { mutateTournament, sponsorNotFound, sponsorsOf } from '../../workspace/tournaments';

export default defineHandler('removeTournamentSponsor', async (ctx) => {
  const { tournamentId, sponsorId } = ctx.request.pathParams;
  const { response } = await mutateTournament(ctx, tournamentId, (t) => {
    const sponsors = sponsorsOf(t);
    if (!sponsors.some((s) => s.id === sponsorId)) throw sponsorNotFound();
    return {
      changes: { sponsors: sponsors.filter((s) => s.id !== sponsorId) },
      respond: () => json(204, undefined),
    };
  });
  return response;
});
