// PATCH /orgs/{orgId}/courts/{catalogCourtId} (#230): rename, renumber (null clears), deactivate or reactivate.
// Tournament courts keep their own name and number, so nothing here changes a tournament.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import { body, json } from '../../handler-support';
import { errors } from '../../http/problem';
import { etag } from '../../middleware/conditional';
import { catalogCourtToApi, getCatalogCourt, type CatalogCourtRecord } from '../../workspace/catalog-courts';
import { allowListed, mutateItem } from '../../workspace/common';

export default defineHandler('updateCatalogCourt', async (ctx) => {
  const { orgId, catalogCourtId } = ctx.request.pathParams;
  const changes = allowListed(body<Schema<'CatalogCourtUpdate'>>(ctx), ['name', 'number', 'active'] as const);
  const { response } = await mutateItem<CatalogCourtRecord>(ctx, {
    key: keys.catalogCourt(orgId, catalogCourtId),
    load: () => getCatalogCourt(ctx, orgId, catalogCourtId),
    notFound: () => errors.notFound('CATALOG_COURT_NOT_FOUND', 'Catalogue court not found.'),
    build: () => ({ changes, respond: (next) => json(200, catalogCourtToApi(next), { etag: etag(next.ver) }) }),
  });
  return response;
});
