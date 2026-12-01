// POST /orgs/{orgId}/venues (spec 03): a venue item and its org listing, in one transaction.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import type { VenueRecord } from '../../data/repositories';
import { keys } from '../../data/keys';
import { transaction } from '../../data/transaction';
import { body, json, nowIso, withIdempotency } from '../../handler-support';
import { etag } from '../../middleware/conditional';
import { assertTimeZone } from '../../workspace/common';
import { requireOrgProfile } from '../../workspace/orgs';
import { venueToApi } from '../../workspace/venues';

export default defineHandler('createVenue', async (ctx) => {
  const { orgId } = ctx.request.pathParams;
  const input = body<Schema<'VenueCreate'>>(ctx);
  await requireOrgProfile(ctx, orgId);
  if (input.timezone) assertTimeZone(input.timezone);
  const now = nowIso(ctx);
  const venue: VenueRecord = {
    id: ctx.deps.ids.next(),
    orgId,
    name: input.name.trim(),
    ...(input.timezone ? { timezone: input.timezone } : {}),
    ...(input.address ? { address: input.address } : {}),
    ver: 1,
    createdAt: now,
    updatedAt: now,
  };
  const response = json(201, venueToApi(venue), { etag: etag(venue.ver), location: `/v1/orgs/${orgId}/venues/${venue.id}` });
  const tx = transaction(ctx.deps.table)
    .put({ ...keys.venue(venue.id), type: 'Venue', ...venue }, { condition: 'attribute_not_exists(PK)' })
    .put({ ...keys.orgVenue(orgId, venue.id), type: 'VenueListing', venueId: venue.id, name: venue.name });
  withIdempotency(ctx, response)(tx);
  await tx.commit();
  return response;
});
