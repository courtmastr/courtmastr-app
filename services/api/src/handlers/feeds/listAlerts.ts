// GET /tournaments/{tournamentId}/alerts (AP14): live-ops alerts newest first, filtered by severity, category, status.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import { json, pageLimit, queryString } from '../../handler-support';
import { loadTournament } from '../../matches/support';
import { alertToApi, logPage } from '../../workspace/feeds';

export default defineHandler('listAlerts', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  await loadTournament(ctx, tournamentId);
  const equal = (['severity', 'category', 'status'] as const).map((f) => [f, queryString(ctx, f)] as const).filter(([, v]) => v !== undefined);
  const page = await logPage(ctx, tournamentId, keys.alertPrefix, {
    limit: pageLimit(ctx),
    cursor: queryString(ctx, 'cursor'),
    filter: (item) => equal.every(([f, v]) => item[f] === v),
  });
  const result: Schema<'LiveOpsAlertPage'> = { items: page.items.map(alertToApi), nextCursor: page.nextCursor };
  return json(200, result);
});
