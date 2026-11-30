// PUT /tournaments/{tournamentId}/entitlements (platform admins only, spec 01): per-tournament overrides of the org's
// paid features; null inherits. Audited. The tournament META change rebuilds its public files.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body, json } from '../../handler-support';
import { tournamentEntitlementsToApi } from '../../realtime/entitlements';
import { mutateTournament, tournamentAudit } from '../../workspace/tournaments';

export default defineHandler('setTournamentEntitlements', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  const input = body<Schema<'TournamentEntitlementsUpdate'>>(ctx);
  const { response } = await mutateTournament(ctx, tournamentId, (t) => {
    const entitlements = { ...tournamentEntitlementsToApi(t), ...input };
    return {
      changes: { entitlements },
      decorate: (tx) =>
        tx.put(tournamentAudit(ctx, tournamentId, { action: 'tournament_entitlements_set', entityType: 'tournament', entityId: tournamentId, description: 'Set tournament entitlements', metadata: entitlements })),
      respond: () => json(200, entitlements),
    };
  });
  return response;
});
