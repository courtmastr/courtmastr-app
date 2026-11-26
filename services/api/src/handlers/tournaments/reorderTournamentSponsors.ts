// PUT /tournaments/{tournamentId}/sponsors/order: sponsorIds must name every sponsor exactly once.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body, json } from '../../handler-support';
import { sponsorToApi } from '../../serializers';
import { reorder } from '../../workspace/common';
import { mutateTournament, sponsorsOf } from '../../workspace/tournaments';

export default defineHandler('reorderTournamentSponsors', async (ctx) => {
  const { sponsorIds } = body<Schema<'SponsorOrder'>>(ctx);
  const { response } = await mutateTournament(ctx, ctx.request.pathParams.tournamentId, (t) => {
    const ordered = reorder(sponsorsOf(t), sponsorIds, 'sponsorIds').map((s, displayOrder) => ({ ...s, displayOrder }));
    return {
      changes: { sponsors: ordered },
      respond: () => json(200, ordered.map(sponsorToApi)),
    };
  });
  return response;
});
