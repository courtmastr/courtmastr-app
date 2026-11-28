// PATCH /reviews/{reviewId} (platform admin): status, featured flag and note; only an approved review can be
// featured. The status index moves with the status; versioned write and a review_moderate audit entry.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { gsiKeys, keys } from '../../data/keys';
import { body, callerUserId, json } from '../../handler-support';
import { errors } from '../../http/problem';
import { cleanText, mutateItem, platformAudit } from '../../workspace/common';
import { getReview, reviewToApi, type ReviewRecord } from '../../workspace/reviews';

export default defineHandler('moderateReview', async (ctx) => {
  const input = body<Schema<'ReviewModeration'>>(ctx);
  const { reviewId } = ctx.request.pathParams;
  const { response } = await mutateItem<ReviewRecord>(ctx, {
    key: keys.review(reviewId),
    load: () => getReview(ctx, reviewId),
    notFound: () => errors.notFound('REVIEW_NOT_FOUND', 'Review not found.'),
    build: (current) => {
      const status = input.status ?? current.status;
      const isFeatured = status === 'approved' ? (input.isFeatured ?? current.isFeatured) : false;
      if (input.isFeatured === true && status !== 'approved') throw errors.unprocessable('NOT_APPROVED', 'Only an approved review can be featured.');
      const now = ctx.now.toISOString();
      const index = gsiKeys.reviewByStatus(status, current.createdAt, current.id);
      const changes: Record<string, unknown> = {
        status,
        isFeatured,
        moderatedByUserId: callerUserId(ctx),
        moderatedAt: now,
        GSI2PK: index.GSI2PK,
        GSI2SK: index.GSI2SK,
        ...(input.moderationNote !== undefined ? { moderationNote: cleanText(input.moderationNote, 500) } : {}),
      };
      return {
        changes,
        decorate: (tx) =>
          tx.put(platformAudit(ctx, { action: 'review_moderate', entityType: 'review', entityId: reviewId, description: `Review ${status}${isFeatured ? ' (featured)' : ''}`, metadata: { from: current.status, to: status } })),
        respond: (next) => {
          const { GSI2PK: _pk, GSI2SK: _sk, ...view } = next as ReviewRecord & { GSI2PK?: string; GSI2SK?: string };
          return json(200, reviewToApi(view));
        },
      };
    },
  });
  return response;
});
