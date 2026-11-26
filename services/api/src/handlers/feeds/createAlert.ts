// POST /tournaments/{tournamentId}/alerts: staff raise a live-ops alert; status is server-set to active (SEC-12).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import { transaction } from '../../data/transaction';
import { body, json, withIdempotency } from '../../handler-support';
import { actorOf, loadTournament } from '../../matches/support';
import { cleanText } from '../../workspace/common';
import { alertToApi } from '../../workspace/feeds';

export default defineHandler('createAlert', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  const input = body<Schema<'LiveOpsAlertCreate'>>(ctx);
  await loadTournament(ctx, tournamentId);
  const now = ctx.now.toISOString();
  const id = ctx.deps.ids.next();
  const item = {
    ...keys.alert(tournamentId, now, id),
    type: 'Alert',
    id,
    tournamentId,
    severity: input.severity,
    category: input.category,
    title: cleanText(input.title, 120),
    ...(input.message ? { message: cleanText(input.message, 1000) } : {}),
    ...(input.details ? { details: input.details } : {}),
    status: 'active',
    createdBy: actorOf(ctx).actorId,
    ver: 1,
    createdAt: now,
  };
  const response = json(201, alertToApi(item));
  const tx = transaction(ctx.deps.table).put(item, { condition: 'attribute_not_exists(PK)' });
  withIdempotency(ctx, response)(tx);
  await tx.commit();
  return response;
});
