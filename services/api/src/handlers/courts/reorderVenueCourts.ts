// PUT /orgs/{orgId}/venues/{venueId}/courts/order (spec 06 6b): renumber the venue's courts in the order given.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body, json } from '../../handler-support';
import { venueCourtToApi } from '../../matches/courts';
import { orgAudit } from '../../workspace/common';
import { loadOrgVenue, reorderVenueCourts } from '../../workspace/venues';

export default defineHandler('reorderVenueCourts', async (ctx) => {
  const { orgId, venueId } = ctx.request.pathParams;
  await loadOrgVenue(ctx, orgId, venueId);
  const { courtIds } = body<Schema<'CourtOrder'>>(ctx);
  const courts = await reorderVenueCourts(ctx, venueId, courtIds, (tx) =>
    tx.put(orgAudit(ctx, orgId, { action: 'venue_courts_reorder', entityType: 'venue', entityId: venueId, description: `Reordered the courts of venue ${venueId}`, metadata: { courtIds } })),
  );
  return json(200, courts.map(venueCourtToApi));
});
