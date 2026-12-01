// GET /orgs/{orgId}/venues (spec 03): the org's venues by name.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { json, pageLimit, queryString } from '../../handler-support';
import { offsetPage, requireOrgProfile } from '../../workspace/orgs';
import { venueToApi } from '../../workspace/venues';

export default defineHandler('listVenues', async (ctx) => {
  const { orgId } = ctx.request.pathParams;
  await requireOrgProfile(ctx, orgId);
  const page = offsetPage(await ctx.deps.repos.venues.listByOrg(orgId), queryString(ctx, 'cursor'), pageLimit(ctx));
  const result: Schema<'VenuePage'> = { items: page.items.map(venueToApi), nextCursor: page.nextCursor };
  return json(200, result);
});
