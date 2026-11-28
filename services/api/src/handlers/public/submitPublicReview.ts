// POST /public/reviews (anonymous, rate limited per IP): always stored pending with source=public.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body } from '../../handler-support';
import { submitReview } from '../../workspace/reviews';

export default defineHandler('submitPublicReview', async (ctx) => submitReview(ctx, body<Schema<'SubmitReviewPayload'>>(ctx), { source: 'public' }));
