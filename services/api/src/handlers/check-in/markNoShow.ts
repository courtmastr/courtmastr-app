// markNoShow: server-set status ['approved'] -> no_show, audited.
import { defineHandler } from '../../context';
import { loadTournament } from '../../matches/support';
import { registrationLabel, transitionRegistration } from '../../workspace/registrations';

export default defineHandler('markNoShow', async (ctx) => {
  const { tournamentId, registrationId } = ctx.request.pathParams;
  const tournament = await loadTournament(ctx, tournamentId);
  return transitionRegistration(ctx, tournament, registrationId, { from: ['approved'], to: 'no_show', action: 'no_show_mark', describe: async (r) => `Marked no-show for ${await registrationLabel(ctx, tournamentId, r)}` });
});
