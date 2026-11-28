// POST /orgs/{orgId}/courts (#230): a court of the org's own catalogue. Its external IDs (INT-03) are claimed in the
// same transaction and are unique per org and system, so one facility resource ID names one catalogue court.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import { transaction } from '../../data/transaction';
import { body, json, nowIso, withIdempotency } from '../../handler-support';
import { errors } from '../../http/problem';
import { etag } from '../../middleware/conditional';
import { catalogCourtToApi, type CatalogCourtRecord } from '../../workspace/catalog-courts';
import { prepareClaims } from '../../workspace/external-refs';

export default defineHandler('createCatalogCourt', async (ctx) => {
  const { orgId } = ctx.request.pathParams;
  const input = body<Schema<'CatalogCourtCreate'>>(ctx);
  const now = nowIso(ctx);
  const id = ctx.deps.ids.next();
  const claims = await prepareClaims(ctx, orgId, { entityType: 'catalog_court', entityId: id }, input.externalRefs);
  const record: CatalogCourtRecord = {
    id,
    orgId,
    name: input.name,
    ...(input.number !== undefined ? { number: input.number } : {}),
    active: input.active ?? true,
    ...(input.externalRefs?.length ? { externalRefs: input.externalRefs } : {}),
    ver: 1,
    createdAt: now,
    updatedAt: now,
  };
  const response = json(201, catalogCourtToApi(record), { etag: etag(record.ver), location: `/v1/orgs/${orgId}/courts/${id}` });
  const tx = transaction(ctx.deps.table)
    .conditionCheck(keys.org(orgId), { condition: 'attribute_exists(PK)' }, () => errors.notFound('ORG_NOT_FOUND', 'Organization not found.'))
    .put({ ...keys.catalogCourt(orgId, id), type: 'CatalogCourt', ...record }, { condition: 'attribute_not_exists(PK)' });
  claims(tx);
  withIdempotency(ctx, response)(tx);
  await tx.commit();
  return response;
});
