// PATCH /tournaments/{tournamentId}/alerts/{alertId}: active -> acknowledged -> resolved (or active -> resolved),
// conditioned on the status that was read; a repeated move is a no-op.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import { transaction } from '../../data/transaction';
import { body, json } from '../../handler-support';
import { errors } from '../../http/problem';
import { actorOf } from '../../matches/support';
import { alertToApi } from '../../workspace/feeds';

const ALLOWED_FROM: Record<'acknowledged' | 'resolved', readonly string[]> = { acknowledged: ['active'], resolved: ['active', 'acknowledged'] };

export default defineHandler('updateAlert', async (ctx) => {
  const { tournamentId, alertId } = ctx.request.pathParams;
  const { status } = body<Schema<'LiveOpsAlertUpdate'>>(ctx);
  const alerts = await ctx.deps.table.queryAll({
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
    ExpressionAttributeValues: { ':pk': keys.tournamentLogPartition(tournamentId), ':prefix': keys.alertPrefix },
    ConsistentRead: true,
  });
  const current = alerts.find((a) => a.id === alertId);
  if (!current) throw errors.notFound('ALERT_NOT_FOUND', 'Alert not found.');
  if (current.status === status) return json(200, alertToApi(current));
  if (!ALLOWED_FROM[status].includes(String(current.status))) throw errors.conflict('INVALID_ALERT_STATUS', `A ${String(current.status)} alert cannot be ${status}.`);
  const now = ctx.now.toISOString();
  const by = actorOf(ctx).actorId;
  const fields = status === 'acknowledged' ? { acknowledgedBy: by, acknowledgedAt: now } : { resolvedBy: by, resolvedAt: now };
  const next = { ...current, status, ...fields };
  await transaction(ctx.deps.table)
    .update(
      { PK: String(current.PK), SK: String(current.SK) },
      `SET #status = :to, ${Object.keys(fields).map((f) => `${f} = :${f}`).join(', ')}`,
      {
        condition: '#status = :from',
        names: { '#status': 'status' },
        values: { ':to': status, ':from': current.status, ...Object.fromEntries(Object.entries(fields).map(([f, v]) => [`:${f}`, v])) },
      },
      () => errors.conflict('ALERT_CHANGED', 'The alert changed concurrently; reload and retry.'),
    )
    .commit();
  return json(200, alertToApi(next));
});
