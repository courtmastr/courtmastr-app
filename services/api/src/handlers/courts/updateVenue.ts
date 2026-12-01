// PATCH /orgs/{orgId}/venues/{venueId} (spec 03): name, timezone, address. A rename also renames the org listing.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import type { VenueRecord } from '../../data/repositories';
import { body, json } from '../../handler-support';
import { errors } from '../../http/problem';
import { etag } from '../../middleware/conditional';
import { allowListed, assertTimeZone, mutateItem } from '../../workspace/common';
import { loadOrgVenue, venueToApi } from '../../workspace/venues';

export default defineHandler('updateVenue', async (ctx) => {
  const { orgId, venueId } = ctx.request.pathParams;
  const changes: Record<string, unknown> = allowListed(body<Schema<'VenueUpdate'>>(ctx), ['name', 'timezone', 'address'] as const);
  if (typeof changes.timezone === 'string') assertTimeZone(changes.timezone);
  if (typeof changes.name === 'string') changes.name = changes.name.trim();
  const { response } = await mutateItem<VenueRecord>(ctx, {
    key: keys.venue(venueId),
    load: () => loadOrgVenue(ctx, orgId, venueId),
    notFound: () => errors.notFound('VENUE_NOT_FOUND', 'Venue not found.'),
    build: () => ({
      changes,
      decorate: (tx, next) => {
        if (changes.name !== undefined) tx.update(keys.orgVenue(orgId, venueId), 'SET #name = :name', { names: { '#name': 'name' }, values: { ':name': next.name } });
      },
      respond: (next) => json(200, venueToApi(next), { etag: etag(next.ver) }),
    }),
  });
  return response;
});
