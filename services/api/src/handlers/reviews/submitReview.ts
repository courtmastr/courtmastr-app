// POST /reviews (signed in, rate limited per user): stored pending with source=authenticated.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body, callerUserId, userPrincipal } from '../../handler-support';
import { submitReview } from '../../workspace/reviews';

export default defineHandler('submitReview', async (ctx) =>
  submitReview(ctx, body<Schema<'SubmitReviewPayload'>>(ctx), { source: 'authenticated', userId: callerUserId(ctx), email: userPrincipal(ctx).email }),
);
