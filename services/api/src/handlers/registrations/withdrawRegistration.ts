// POST .../registrations/{registrationId}/withdraw: a server-set status change (SEC-12), versioned and audited.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body } from '../../handler-support';
import { loadTournament } from '../../matches/support';
import { cleanText } from '../../workspace/common';
import { transitionRegistration } from '../../workspace/registrations';

export default defineHandler('withdrawRegistration', async (ctx) => {
  const { tournamentId, registrationId } = ctx.request.pathParams;
  const reason = cleanText(body<Schema<'RegistrationReason'> | undefined>(ctx)?.reason ?? '', 500);
  const tournament = await loadTournament(ctx, tournamentId);
  return transitionRegistration(
    ctx,
    tournament,
    registrationId,
    {
      from: ['pending', 'approved', 'no_show'],
      to: 'withdrawn',
      action: 'registration_withdraw',
      describe: (r) => `Withdrew registration ${r.id}${reason ? `: ${reason}` : ''}`,
    },
    reason ? { reason } : undefined,
  );
});
