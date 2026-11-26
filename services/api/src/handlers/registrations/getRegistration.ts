// GET /tournaments/{tournamentId}/registrations/{registrationId}: staff, or the registrant or partner (self).
import { defineHandler } from '../../context';
import { json } from '../../handler-support';
import { loadTournament } from '../../matches/support';
import { etag } from '../../middleware/conditional';
import { loadRegistration, viewWithToday } from '../../workspace/registrations';

export default defineHandler('getRegistration', async (ctx) => {
  const { tournamentId, registrationId } = ctx.request.pathParams;
  const tournament = await loadTournament(ctx, tournamentId);
  const reg = await loadRegistration(ctx, tournamentId, registrationId);
  return json(200, await viewWithToday(ctx, tournament, reg), { etag: etag(reg.ver) });
});
