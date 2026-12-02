// PUT /tournaments/{tournamentId}/courts/order (spec 06 6b): renumber the tournament's own courts in the order given.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body, json } from '../../handler-support';
import { courtToApi } from '../../matches/courts';
import { tournamentAudit } from '../../workspace/common';
import { reorderVenueCourts, soleVenueOf } from '../../workspace/venues';

export default defineHandler('reorderCourts', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  const venueId = await soleVenueOf(ctx, tournamentId);
  const { courtIds } = body<Schema<'CourtOrder'>>(ctx);
  const courts = await reorderVenueCourts(ctx, venueId, courtIds, (tx) =>
    tx.put(tournamentAudit(ctx, tournamentId, { action: 'courts_reorder', entityType: 'court', entityId: tournamentId, description: 'Reordered the courts', metadata: { courtIds } })),
  );
  return json(200, courts.map((c) => courtToApi(c, tournamentId)));
});
