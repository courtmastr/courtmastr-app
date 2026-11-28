// POST /merge-requests/{mergeRequestId}/execute (platform admin): approved -> executing under a lease (an expired
// lease may be taken over), the idempotent merge steps, then executing -> completed with the merge_execute audit
// entry. Answers 202 with the player_merge Operation (it runs inline in this build).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { transaction } from '../../data/transaction';
import { callerUserId, json } from '../../handler-support';
import { errors } from '../../http/problem';
import { platformAudit } from '../../workspace/common';
import { MERGE_LEASE_MS, moveMergeRequest, performMerge, requireMergeRequest } from '../../workspace/merge-requests';
import { newOperation, operationToApi, saveOperation } from '../../workspace/operations';

const MERGE_FAILED = { type: 'about:blank', title: 'Merge failed', status: 500, code: 'MERGE_FAILED', detail: 'The merge stopped; execute again after the lease expires.' } as Schema<'Problem'>;

export default defineHandler('executeMerge', async (ctx) => {
  const id = ctx.request.pathParams.mergeRequestId;
  const current = await requireMergeRequest(ctx, id);
  const now = ctx.now.toISOString();
  const leaseExpired = current.status === 'executing' && (current.leaseUntil ?? '') < now;
  if (current.status !== 'approved' && !leaseExpired) {
    throw errors.conflict(current.status === 'executing' ? 'MERGE_IN_PROGRESS' : 'INVALID_MERGE_STATUS', `A ${current.status} merge request cannot be executed.`);
  }
  const claim = transaction(ctx.deps.table);
  const leaseUntil = new Date(ctx.now.getTime() + MERGE_LEASE_MS).toISOString();
  const executing = moveMergeRequest(claim, current, 'executing', { leaseUntil }, now);
  await claim.commit();

  let op = await saveOperation(ctx, { ...newOperation(ctx, { type: 'player_merge', resourceUrl: `/v1/merge-requests/${id}`, createdBy: callerUserId(ctx) }), status: 'running' });
  let result: Record<string, number>;
  try {
    result = await performMerge(ctx, executing);
  } catch (err) {
    // The lease stays: a later execute call resumes once it expires (every step is idempotent).
    await saveOperation(ctx, { ...op, status: 'failed', error: MERGE_FAILED });
    throw err;
  }
  const finish = transaction(ctx.deps.table);
  moveMergeRequest(finish, executing, 'completed', { completedAt: ctx.now.toISOString(), result }, ctx.now.toISOString());
  finish.put(
    platformAudit(ctx, {
      action: 'merge_execute',
      entityType: 'merge_request',
      entityId: id,
      description: `Merged player ${executing.sourcePlayerId} into ${executing.targetPlayerId}`,
      metadata: result,
    }),
  );
  await finish.commit();
  op = await saveOperation(ctx, { ...op, status: 'succeeded', progress: { done: 1, total: 1 }, result });
  return json(202, operationToApi(op), { location: `/v1/operations/${op.id}` });
});
