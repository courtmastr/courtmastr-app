// POST /merge-requests/{mergeRequestId}/approve (platform admin, not the requester: SEC-07). A request between two
// identities linked to different users needs conflictOverrideConfirmed. pending -> approved, conditioned (COR-13).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { transaction } from '../../data/transaction';
import { body, callerUserId, json, withIdempotency } from '../../handler-support';
import { errors } from '../../http/problem';
import { cleanText, platformAudit } from '../../workspace/common';
import { mergeRequestToApi, moveMergeRequest, requireMergeRequest } from '../../workspace/merge-requests';

export default defineHandler('approveMergeRequest', async (ctx) => {
  const decision = body<Schema<'MergeDecision'> | undefined>(ctx) ?? {};
  const reviewer = callerUserId(ctx);
  const current = await requireMergeRequest(ctx, ctx.request.pathParams.mergeRequestId);
  if (current.requestedBy === reviewer) throw errors.forbidden('SELF_REVIEW', 'The requester cannot review their own merge request.');
  if (current.status !== 'pending') throw errors.conflict('INVALID_MERGE_STATUS', `A ${current.status} merge request cannot be approved.`);
  if (current.conflictingUserIds && decision.conflictOverrideConfirmed !== true) {
    throw errors.unprocessable('CONFLICT_OVERRIDE_REQUIRED', 'Both players are linked to different users; confirm with conflictOverrideConfirmed.');
  }
  const now = ctx.now.toISOString();
  const tx = transaction(ctx.deps.table);
  const next = moveMergeRequest(
    tx,
    current,
    'approved',
    { reviewedBy: reviewer, reviewedAt: now, ...(decision.note ? { reviewNote: cleanText(decision.note, 1000) } : {}), ...(current.conflictingUserIds ? { conflictOverrideConfirmed: true } : {}) },
    now,
  );
  tx.put(platformAudit(ctx, { action: 'merge_request_approve', entityType: 'merge_request', entityId: current.id, description: `Approved merging ${current.sourcePlayerId} into ${current.targetPlayerId}` }));
  const response = json(200, mergeRequestToApi(next));
  withIdempotency(ctx, response)(tx);
  await tx.commit();
  return response;
});
