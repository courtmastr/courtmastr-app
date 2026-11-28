// GET /orgs/{orgId}/external-refs/{entityType}/{system}/{externalId} (INT-03): the CourtMastr id a partner ID names
// inside this organization. A claim whose record was deleted is 404, like a ref that was never set. A court ref is
// unique per tournament, so it needs `tournamentId` (422 TOURNAMENT_REQUIRED).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { json } from '../../handler-support';
import { errors } from '../../http/problem';
import { hrefOf, liveClaim, type ExternalEntityType } from '../../workspace/external-refs';

export default defineHandler('resolveExternalRef', async (ctx) => {
  const { orgId, entityType, system, externalId } = ctx.request.pathParams;
  const tournamentId = typeof ctx.request.query.tournamentId === 'string' ? ctx.request.query.tournamentId : undefined;
  if (entityType === 'court' && !tournamentId) throw errors.unprocessable('TOURNAMENT_REQUIRED', 'A court external ID is unique per tournament; pass tournamentId.');
  const target = await liveClaim(ctx, orgId, entityType as ExternalEntityType, { system, externalId }, tournamentId);
  if (!target) throw errors.notFound('EXTERNAL_REF_NOT_FOUND', 'No record has this external ID in this organization.');
  const result: { -readonly [K in keyof Schema<'ExternalRefTarget'>]: Schema<'ExternalRefTarget'>[K] } = {
    entityType: target.entityType,
    system,
    externalId,
    entityId: target.entityId,
    ...(target.tournamentId ? { tournamentId: target.tournamentId } : {}),
  };
  const href = hrefOf(target, orgId);
  if (href) result.href = href;
  return json(200, result);
});
