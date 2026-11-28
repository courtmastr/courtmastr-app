// GET /orgs/{orgId}/events (ARCH-09): one page of the org change feed (ORG#o#EVT, written by the projector), oldest
// first. Only settled events are handed out (older than SETTLE_MS), so a stream record processed late never lands
// behind a cursor a poller already holds. The cursor is the last event's sort key (or the settle point of an empty
// page), base64url-encoded.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import { json } from '../../handler-support';
import { errors } from '../../http/problem';

/** How long an event waits before the feed hands it out. Stream records reach the projector within seconds. */
export const SETTLE_MS = 15_000;

const decodeAfter = (cursor: string): string => {
  const sk = Buffer.from(cursor, 'base64url').toString('utf8');
  if (!/^\d{4}-\d{2}-\d{2}T[\d:.]+Z(#\d+)?$/.test(sk)) throw errors.badRequest('INVALID_CURSOR', 'The cursor is not valid for this feed.', [{ pointer: 'after', code: 'invalid' }]);
  return sk;
};

export default defineHandler('listOrgEvents', async (ctx) => {
  const { orgId } = ctx.request.pathParams;
  const query = ctx.request.query;
  const limit = typeof query.limit === 'number' ? query.limit : 25;
  const entityType = typeof query.entityType === 'string' ? query.entityType : undefined;
  const after = typeof query.after === 'string' ? decodeAfter(query.after) : '0';
  const settled = new Date(ctx.now.getTime() - SETTLE_MS).toISOString();
  const page = await ctx.deps.table.query({
    KeyConditionExpression: 'PK = :pk AND SK BETWEEN :after AND :settled',
    ...(entityType ? { FilterExpression: 'entityType = :entityType' } : {}),
    ExpressionAttributeValues: { ':pk': keys.orgEvents(orgId), ':after': after, ':settled': settled, ...(entityType ? { ':entityType': entityType } : {}) },
    Limit: limit,
  });
  const items = page.items.filter((item) => String(item.SK) !== after);
  // A full page resumes after its last read item; a short page has read everything up to the settle point.
  const lastRead = page.lastKey ? String(page.lastKey.SK) : settled;
  const result: Schema<'OrgEventPage'> = {
    items: items.map((item) => ({
      eventKey: String(item.SK),
      type: String(item.eventType),
      entityType: String(item.entityType),
      entityId: String(item.entityId),
      tournamentId: String(item.tournamentId),
      at: String(item.at),
    })),
    nextCursor: Buffer.from(lastRead > after ? lastRead : after).toString('base64url'),
  };
  return json(200, result);
});
