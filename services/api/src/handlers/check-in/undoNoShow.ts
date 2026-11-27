// undoNoShow: server-set status ['no_show'] -> approved, audited.
import { defineHandler } from '../../context';
import { loadTournament } from '../../matches/support';
import { registrationLabel, transitionRegistration } from '../../workspace/registrations';

export default defineHandler('undoNoShow', async (ctx) => {
  const { tournamentId, registrationId } = ctx.request.pathParams;
  const tournament = await loadTournament(ctx, tournamentId);
  return transitionRegistration(ctx, tournament, registrationId, { from: ['no_show'], to: 'approved', action: 'no_show_restore', describe: async (r) => `Cleared no-show for ${await registrationLabel(ctx, tournamentId, r)}` });
});
