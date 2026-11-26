// POST .../registrations/{registrationId}/reject: a server-set status change (SEC-12), versioned and audited.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body } from '../../handler-support';
import { loadTournament } from '../../matches/support';
import { cleanText } from '../../workspace/common';
import { transitionRegistration } from '../../workspace/registrations';

export default defineHandler('rejectRegistration', async (ctx) => {
  const { tournamentId, registrationId } = ctx.request.pathParams;
  const reason = cleanText(body<Schema<'RegistrationReason'> | undefined>(ctx)?.reason ?? '', 500);
  const tournament = await loadTournament(ctx, tournamentId);
  return transitionRegistration(
    ctx,
    tournament,
    registrationId,
    {
      from: ['pending'],
      to: 'rejected',
      action: 'registration_reject',
      describe: (r) => `Rejected registration ${r.id}${reason ? `: ${reason}` : ''}`,
    },
    reason ? { reason } : undefined,
  );
});
