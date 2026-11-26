// POST .../registrations/{registrationId}/reinstate: a server-set status change (SEC-12), versioned and audited.
import { defineHandler } from '../../context';
import { actorOf, loadTournament } from '../../matches/support';
import { transitionRegistration } from '../../workspace/registrations';

export default defineHandler('reinstateRegistration', async (ctx) => {
  const { tournamentId, registrationId } = ctx.request.pathParams;
  const tournament = await loadTournament(ctx, tournamentId);
  return transitionRegistration(
    ctx,
    tournament,
    registrationId,
    {
      from: ['withdrawn', 'rejected'],
      to: 'approved',
      action: 'registration_reinstate',
      describe: (r) => `Reinstated registration ${r.id}`,
      extra: () => ({ approvedAt: ctx.now.toISOString(), approvedBy: actorOf(ctx).actorId }),
    },
  );
});
