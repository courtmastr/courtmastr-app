// Reviews Store — public approved reviews (GET /public/reviews) and platform-admin moderation (GET/PATCH /reviews).
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { api, call, collectPages, toDate, type Schema } from '@/services/api';
import { submitReview as submitReviewRequest } from '@/services/reviewsService';
import type {
  ReviewRecord,
  ReviewStatus,
  SubmitReviewPayload,
  SubmitReviewResponse,
} from '@/types';
import { logger } from '@/utils/logger';

interface ReviewSubscriptionOptions {
  tournamentId?: string;
  featuredOnly?: boolean;
  limitCount?: number;
}

const mapReview = (r: Schema<'ReviewRecord'>): ReviewRecord => ({
  id: r.id,
  status: r.status,
  rating: r.rating,
  quote: r.quote,
  displayName: r.displayName,
  organization: r.organization,
  source: r.source,
  submitterUserId: r.submitterUserId ?? null,
  submitterEmail: r.submitterEmail ?? null,
  tournamentId: r.tournamentId,
  tournamentName: r.tournamentName,
  isFeatured: r.isFeatured,
  moderationNote: r.moderationNote,
  moderatedByUserId: r.moderatedByUserId,
  moderatedAt: toDate(r.moderatedAt),
  createdAt: toDate(r.createdAt) ?? new Date(),
  updatedAt: toDate(r.updatedAt) ?? new Date(),
});

const mapPublicReview = (r: Schema<'PublicReview'>): ReviewRecord => ({
  id: r.id,
  status: 'approved',
  rating: r.rating,
  quote: r.quote,
  displayName: r.displayName,
  organization: r.organization,
  source: 'authenticated',
  tournamentName: r.tournamentName,
  isFeatured: r.isFeatured,
  createdAt: toDate(r.createdAt) ?? new Date(),
  updatedAt: toDate(r.createdAt) ?? new Date(),
});

export const useReviewStore = defineStore('reviews', () => {
  const pendingReviews = ref<ReviewRecord[]>([]);
  const approvedReviews = ref<ReviewRecord[]>([]);
  const rejectedReviews = ref<ReviewRecord[]>([]);
  const loading = ref(false);
  const submitting = ref(false);
  const error = ref<string | null>(null);

  const featuredReviews = computed(() =>
    approvedReviews.value.filter((review) => review.isFeatured === true)
  );

  const totalPending = computed(() => pendingReviews.value.length);

  /** Kept for the views that "subscribe": reviews are fetched, not streamed. */
  const unsubscribeApprovedReviews = (): void => {};
  const unsubscribeModerationQueues = (): void => {};
  const unsubscribeAll = (): void => {};

  const fetchApprovedReviews = async (options: ReviewSubscriptionOptions = {}): Promise<void> => {
    loading.value = true;
    error.value = null;
    try {
      const pageSize = options.limitCount && options.limitCount > 0 ? Math.min(options.limitCount, 100) : 50;
      const page = await call(
        api.GET('/public/reviews', {
          params: {
            query: {
              limit: pageSize,
              featured: options.featuredOnly || undefined,
              tournamentId: options.tournamentId,
            },
          },
        }),
        { toast: false },
      );
      approvedReviews.value = page.items.map(mapPublicReview);
    } catch (err) {
      logger.error('Error loading approved reviews:', err);
      error.value = 'Unable to load approved reviews.';
    } finally {
      loading.value = false;
    }
  };

  const subscribeApprovedReviews = (options: ReviewSubscriptionOptions = {}): void => {
    void fetchApprovedReviews(options);
  };

  const fetchByStatus = async (status: ReviewStatus): Promise<ReviewRecord[]> => {
    const items = await collectPages((cursor) =>
      call(api.GET('/reviews', { params: { query: { cursor, limit: 100, status } } }), { toast: 'Failed to load reviews' }),
    );
    return items.map(mapReview);
  };

  const fetchModerationQueues = async (): Promise<void> => {
    error.value = null;
    try {
      const [pending, approved, rejected] = await Promise.all([
        fetchByStatus('pending'),
        fetchByStatus('approved'),
        fetchByStatus('rejected'),
      ]);
      pendingReviews.value = pending;
      approvedReviews.value = approved;
      rejectedReviews.value = rejected;
    } catch (err) {
      logger.error('Error loading review queues:', err);
      error.value = 'Unable to load reviews.';
    }
  };

  const subscribeModerationQueues = (): void => {
    void fetchModerationQueues();
  };

  const submitReview = async (payload: SubmitReviewPayload): Promise<SubmitReviewResponse> => {
    submitting.value = true;
    error.value = null;
    try {
      return await submitReviewRequest(payload);
    } catch (err) {
      logger.error('Error submitting review:', err);
      error.value = 'Failed to submit review.';
      throw err;
    } finally {
      submitting.value = false;
    }
  };

  const applyModeration = async (reviewId: string, body: Schema<'ReviewModeration'>): Promise<void> => {
    await call(api.PATCH('/reviews/{reviewId}', { params: { path: { reviewId } }, body }), { toast: 'Failed to update review' });
    await fetchModerationQueues();
  };

  /** The server records who moderated; the actor argument is ignored. */
  const moderateReview = async (
    reviewId: string,
    status: Exclude<ReviewStatus, 'pending'>,
    options: { moderationNote?: string; isFeatured?: boolean; moderatedByUserId?: string } = {}
  ): Promise<void> => {
    await applyModeration(reviewId, {
      status,
      isFeatured: options.isFeatured ?? false,
      moderationNote: options.moderationNote?.trim() || undefined,
    });
  };

  const setFeatured = async (reviewId: string, isFeatured: boolean): Promise<void> => {
    await applyModeration(reviewId, { isFeatured });
  };

  return {
    pendingReviews,
    approvedReviews,
    rejectedReviews,
    featuredReviews,
    loading,
    submitting,
    error,
    totalPending,
    subscribeApprovedReviews,
    subscribeModerationQueues,
    submitReview,
    moderateReview,
    setFeatured,
    unsubscribeApprovedReviews,
    unsubscribeModerationQueues,
    unsubscribeAll,
  };
});
