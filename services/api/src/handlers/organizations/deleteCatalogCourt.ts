// DELETE /orgs/{orgId}/courts/{catalogCourtId} (#230). Tournament courts that reference it keep their own name, number
// and state, so no tournament changes. Its external ID claims go stale and a new record may take them over (INT-03).
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import { transaction } from '../../data/transaction';
import { json } from '../../handler-support';
import { errors } from '../../http/problem';

export default defineHandler('deleteCatalogCourt', async (ctx) => {
  const { orgId, catalogCourtId } = ctx.request.pathParams;
  const notFound = (): Error => errors.notFound('CATALOG_COURT_NOT_FOUND', 'Catalogue court not found.');
  await transaction(ctx.deps.table).delete(keys.catalogCourt(orgId, catalogCourtId), { condition: 'attribute_exists(PK)' }, notFound).commit();
  return json(204, undefined);
});
