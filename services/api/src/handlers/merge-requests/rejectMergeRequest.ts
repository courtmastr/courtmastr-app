// POST /merge-requests/{mergeRequestId}/reject (platform admin, not the requester). pending -> rejected; the source
// player returns to active in the same transaction.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { transaction } from '../../data/transaction';
import { body, callerUserId, json, withIdempotency } from '../../handler-support';
import { errors } from '../../http/problem';
import { cleanText, platformAudit } from '../../workspace/common';
import { mergeRequestToApi, moveMergeRequest, requireMergeRequest, setIdentityStatus } from '../../workspace/merge-requests';

export default defineHandler('rejectMergeRequest', async (ctx) => {
  const decision = body<Schema<'MergeDecision'> | undefined>(ctx) ?? {};
  const reviewer = callerUserId(ctx);
  const current = await requireMergeRequest(ctx, ctx.request.pathParams.mergeRequestId);
  if (current.requestedBy === reviewer) throw errors.forbidden('SELF_REVIEW', 'The requester cannot review their own merge request.');
  if (current.status !== 'pending') throw errors.conflict('INVALID_MERGE_STATUS', `A ${current.status} merge request cannot be rejected.`);
  const now = ctx.now.toISOString();
  const tx = transaction(ctx.deps.table);
  const next = moveMergeRequest(tx, current, 'rejected', { reviewedBy: reviewer, reviewedAt: now, ...(decision.note ? { reviewNote: cleanText(decision.note, 1000) } : {}) }, now);
  setIdentityStatus(tx, current.sourcePlayerId, 'pending_merge', 'active', now, () => errors.conflict('PLAYER_CHANGED', 'The source player changed concurrently.'));
  tx.put(platformAudit(ctx, { action: 'merge_request_reject', entityType: 'merge_request', entityId: current.id, description: `Rejected merging ${current.sourcePlayerId} into ${current.targetPlayerId}` }));
  const response = json(200, mergeRequestToApi(next));
  withIdempotency(ctx, response)(tx);
  await tx.commit();
  return response;
});
