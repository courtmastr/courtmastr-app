// GET /tournaments/{tournamentId}/audit-logs (AP14, organizer level): newest first, with equality filters on action,
// entityType, entityId and actorId and an optional createdAt window.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import { json, pageLimit, queryString } from '../../handler-support';
import { loadTournament } from '../../matches/support';
import { auditPageToApi, logPage } from '../../workspace/feeds';

export default defineHandler('listAuditLogs', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  await loadTournament(ctx, tournamentId);
  const equal = (['action', 'entityType', 'entityId', 'actorId'] as const).map((f) => [f, queryString(ctx, f)] as const).filter(([, v]) => v !== undefined);
  const from = queryString(ctx, 'from');
  const to = queryString(ctx, 'to');
  const fromMs = from ? Date.parse(from) : Number.NEGATIVE_INFINITY;
  const toMs = to ? Date.parse(to) : Number.POSITIVE_INFINITY;
  const page = await logPage(ctx, tournamentId, keys.auditPrefix, {
    limit: pageLimit(ctx),
    cursor: queryString(ctx, 'cursor'),
    filter: (item) => {
      const at = Date.parse(String(item.createdAt));
      return equal.every(([f, v]) => item[f] === v) && at >= fromMs && at <= toMs;
    },
  });
  const result: Schema<'AuditLogPage'> = { items: await auditPageToApi(ctx, page.items), nextCursor: page.nextCursor };
  return json(200, result);
});
