// POST /merge-requests: any profile holder may ask (self-scoped route); a player only for an identity linked to them.
// The role is derived from the caller. The source turns pending_merge in the same transaction, so a source has one
// open request at a time, even when two are filed concurrently.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import { transaction } from '../../data/transaction';
import { body, callerUserId, json, withIdempotency } from '../../handler-support';
import { errors } from '../../http/problem';
import { isAnyOrgStaff, isPlatformAdmin } from '../../workspace/access';
import { cleanText } from '../../workspace/common';
import { loadMergePair, mergeRequestItem, mergeRequestToApi, setIdentityStatus, type MergeRequestRecord } from '../../workspace/merge-requests';

export default defineHandler('createMergeRequest', async (ctx) => {
  const input = body<Schema<'MergeRequestCreate'>>(ctx);
  const userId = callerUserId(ctx);
  const { source, target } = await loadMergePair(ctx, input.sourcePlayerId, input.targetPlayerId);
  const role: Schema<'MergeRequestRole'> = isPlatformAdmin(ctx) ? 'admin' : (await isAnyOrgStaff(ctx)) ? 'organizer' : 'player';
  if (role === 'player' && source.userId !== userId && target.userId !== userId) {
    throw errors.forbidden('NOT_YOUR_PLAYER', 'Players may only request merges that involve their own player identity.');
  }
  if (source.identityStatus === 'pending_merge') throw errors.conflict('MERGE_PENDING', 'The source player already has an open merge request.');
  const now = ctx.now.toISOString();
  const record: MergeRequestRecord = {
    id: ctx.deps.ids.next(),
    sourcePlayerId: source.id,
    targetPlayerId: target.id,
    requestedBy: userId,
    requestedByRole: role,
    status: 'pending',
    ...(input.reason ? { reason: cleanText(input.reason, 1000) } : {}),
    conflictingUserIds: Boolean(source.userId && target.userId && source.userId !== target.userId),
    ver: 1,
    createdAt: now,
    updatedAt: now,
  };
  const response = json(201, mergeRequestToApi(record), { location: `/v1/merge-requests/${record.id}` });
  const tx = transaction(ctx.deps.table)
    .put(mergeRequestItem(record), { condition: 'attribute_not_exists(PK)' })
    .put({ ...keys.userMergeRequest(userId, now, record.id), type: 'UserMergeRequest', userId, mergeRequestId: record.id, createdAt: now });
  setIdentityStatus(tx, source.id, 'active', 'pending_merge', now, () => errors.conflict('MERGE_PENDING', 'The source player already has an open merge request.'));
  withIdempotency(ctx, response)(tx);
  await tx.commit();
  return response;
});
