// GET /orgs/{orgId}/venues/{venueId} (spec 03): the venue with its courts. Matches on the courts are not shown.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { json } from '../../handler-support';
import { venueCourtToApi } from '../../matches/courts';
import { etag } from '../../middleware/conditional';
import { loadOrgVenue, venueToApi } from '../../workspace/venues';

export default defineHandler('getVenue', async (ctx) => {
  const { orgId, venueId } = ctx.request.pathParams;
  const venue = await loadOrgVenue(ctx, orgId, venueId);
  const courts = await ctx.deps.repos.courts.list(venueId);
  const result: Schema<'VenueDetail'> = { venue: venueToApi(venue), courts: courts.map(venueCourtToApi) };
  return json(200, result, { etag: etag(venue.ver) });
});
