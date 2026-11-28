// GET /orgs/{orgId}/courts/{catalogCourtId} (#230).
import { defineHandler } from '../../context';
import { json } from '../../handler-support';
import { errors } from '../../http/problem';
import { etag, notModified } from '../../middleware/conditional';
import { catalogCourtToApi, getCatalogCourt } from '../../workspace/catalog-courts';

export default defineHandler('getCatalogCourt', async (ctx) => {
  const { orgId, catalogCourtId } = ctx.request.pathParams;
  const court = await getCatalogCourt(ctx, orgId, catalogCourtId);
  if (!court) throw errors.notFound('CATALOG_COURT_NOT_FOUND', 'Catalogue court not found.');
  if (notModified(ctx.request, court.ver)) return { status: 304, headers: { etag: etag(court.ver) } };
  return json(200, catalogCourtToApi(court), { etag: etag(court.ver) });
});
