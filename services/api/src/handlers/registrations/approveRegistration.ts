// POST .../registrations/{registrationId}/approve: a server-set status change (SEC-12), versioned and audited.
import { defineHandler } from '../../context';
import { actorOf, loadTournament } from '../../matches/support';
import { transitionRegistration } from '../../workspace/registrations';

export default defineHandler('approveRegistration', async (ctx) => {
  const { tournamentId, registrationId } = ctx.request.pathParams;
  const tournament = await loadTournament(ctx, tournamentId);
  return transitionRegistration(
    ctx,
    tournament,
    registrationId,
    {
      from: ['pending'],
      to: 'approved',
      action: 'registration_approve',
      describe: (r) => `Approved registration ${r.id}`,
      extra: () => ({ approvedAt: ctx.now.toISOString(), approvedBy: actorOf(ctx).actorId }),
    },
  );
});
