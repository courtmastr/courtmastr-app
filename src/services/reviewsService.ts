// Reviews on the CourtMastr API: signed-in users submit (POST /reviews); the public list is GET /public/reviews.
import { api, call, newIdempotencyKey } from '@/services/api';
import type { SubmitReviewPayload, SubmitReviewResponse } from '@/types';

export const submitReview = async (payload: SubmitReviewPayload): Promise<SubmitReviewResponse> =>
  call(
    api.POST('/reviews', {
      params: { header: { 'Idempotency-Key': newIdempotencyKey() } },
      body: {
        rating: payload.rating,
        quote: payload.quote,
        displayName: payload.displayName,
        organization: payload.organization || undefined,
        tournamentId: payload.tournamentId || undefined,
      },
    }),
    { toast: false },
  );
