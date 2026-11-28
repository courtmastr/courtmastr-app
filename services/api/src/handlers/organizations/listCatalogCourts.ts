// GET /orgs/{orgId}/courts (#230): the org court catalogue, active courts only unless includeInactive.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { json, pageLimit, queryFlag, queryString } from '../../handler-support';
import { errors } from '../../http/problem';
import { offsetPage } from '../../views/workspace';
import { catalogCourtToApi, listCatalogCourts } from '../../workspace/catalog-courts';

export default defineHandler('listCatalogCourts', async (ctx) => {
  const { orgId } = ctx.request.pathParams;
  if (!(await ctx.deps.repos.orgs.get(orgId))) throw errors.notFound('ORG_NOT_FOUND', 'Organization not found.');
  const includeInactive = queryFlag(ctx, 'includeInactive');
  const courts = (await listCatalogCourts(ctx, orgId)).filter((c) => includeInactive || c.active);
  const page = offsetPage(courts, queryString(ctx, 'cursor'), pageLimit(ctx));
  const result: Schema<'CatalogCourtPage'> = { items: page.items.map(catalogCourtToApi), nextCursor: page.nextCursor };
  return json(200, result);
});
