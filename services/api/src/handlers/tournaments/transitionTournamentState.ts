// POST /tournaments/{tournamentId}/state-transitions: the legacy lifecycle (one step forward; BRACKET_LOCKED ->
// BRACKET_GENERATED only with unlock, audited as tournament_state_unlock). COMPLETED aggregates player stats once (COR-12).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body, json } from '../../handler-support';
import { etag } from '../../middleware/conditional';
import { tournamentToApi } from '../../serializers';
import { aggregateTournamentStats } from '../../workspace/stats';
import { assertTransition, mutateTournament, statusIndex, statusOfState, tournamentAudit } from '../../workspace/tournaments';

export default defineHandler('transitionTournamentState', async (ctx) => {
  const input = body<Schema<'TournamentStateTransition'>>(ctx);
  const { tournamentId } = ctx.request.pathParams;
  const { next, response } = await mutateTournament(ctx, tournamentId, (t) => {
    assertTransition(t.state, input.to, input.unlock === true);
    const backwards = input.unlock === true && t.state === 'BRACKET_LOCKED';
    const status = input.status ?? statusOfState(input.to);
    return {
      changes: { state: input.to, status },
      derived: statusIndex(status, t),
      decorate: (tx) =>
        tx.put(
          tournamentAudit(ctx, tournamentId, {
            action: backwards ? 'tournament_state_unlock' : 'tournament_state_change',
            entityType: 'tournament',
            entityId: tournamentId,
            description: `${t.state} -> ${input.to}${input.reason ? `: ${input.reason}` : ''}`,
            metadata: { from: t.state, to: input.to },
          }),
        ),
      respond: (updated) => json(200, tournamentToApi(updated), { etag: etag(updated.ver) }),
    };
  });
  if (next.state === 'COMPLETED') await aggregateTournamentStats(ctx, next);
  return response;
});
