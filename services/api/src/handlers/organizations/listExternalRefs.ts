// GET /orgs/{orgId}/external-refs (ARCH-08): one page of this org's external IDs of one entity type (optionally one
// system), or, with `entityId`, the partner IDs of one CourtMastr record (its reverse items). One Query on
// ORG#o#XREF per page. Stale claims (record deleted) are listed as stored; resolve one to check it is live.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import type { Item } from '../../data/table';
import { json } from '../../handler-support';
import { errors } from '../../http/problem';
import { refTargetToApi, type ExternalEntityType } from '../../workspace/external-refs';

const decodeCursor = (cursor: string, pk: string): Record<string, unknown> => {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && (parsed as Item).PK === pk && typeof (parsed as Item).SK === 'string') return parsed as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw errors.badRequest('INVALID_CURSOR', 'The cursor is not valid for this list.', [{ pointer: 'cursor', code: 'invalid' }]);
};

export default defineHandler('listExternalRefs', async (ctx) => {
  const { orgId } = ctx.request.pathParams;
  const query = ctx.request.query;
  const entityType = String(query.entityType) as ExternalEntityType;
  const system = typeof query.system === 'string' ? query.system : undefined;
  const entityId = typeof query.entityId === 'string' ? query.entityId : undefined;
  const limit = typeof query.limit === 'number' ? query.limit : 25;
  const pk = keys.externalRefPartition(orgId);
  // Reverse items sort as rev#<type>#<entityId>#<system>; claims as <type>#[<t>#]<system>#<externalId>.
  const prefix = entityId ? `${keys.externalRefReversePrefix(entityType, entityId)}${system ?? ''}` : `${entityType}#`;
  const page = await ctx.deps.table.query({
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
    ...(system && !entityId ? { FilterExpression: '#system = :system', ExpressionAttributeNames: { '#system': 'system' } } : {}),
    ExpressionAttributeValues: { ':pk': pk, ':prefix': prefix, ...(system && !entityId ? { ':system': system } : {}) },
    Limit: limit,
    ...(typeof query.cursor === 'string' ? { ExclusiveStartKey: decodeCursor(query.cursor, pk) } : {}),
  });
  const result: Schema<'ExternalRefTargetPage'> = {
    items: page.items.filter((item) => item.type === (entityId ? 'ExternalRefReverse' : 'ExternalRefClaim')).map(refTargetToApi),
    nextCursor: page.lastKey ? Buffer.from(JSON.stringify(page.lastKey)).toString('base64url') : null,
  };
  return json(200, result);
});
