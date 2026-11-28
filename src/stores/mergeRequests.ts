// Merge Requests Store — player identity merges (/merge-requests/**).
// The flow is create (org staff or a platform admin), approve or reject (platform admin), then execute (platform
// admin). Execute answers 202 with an Operation: the server merges the two players in resumable steps (COR-13).
import { defineStore } from 'pinia';
import { ref } from 'vue';
import { api, call, collectPages, newIdempotencyKey, toDate, type Schema } from '@/services/api';
import type { MergeRequest, MergeRequestRole } from '@/types';
import { logger } from '@/utils/logger';

interface RequestMergeInput {
  sourcePlayerId: string;
  targetPlayerId: string;
  /** Derived by the server from the caller; kept for callers that still pass it. */
  requestedBy?: string;
  requestedByRole?: MergeRequestRole;
  reason?: string;
  conflictingUserIds?: boolean;
  conflictOverrideConfirmed?: boolean;
}

const mapMergeRequest = (r: Schema<'MergeRequest'>): MergeRequest => ({
  id: r.id,
  sourcePlayerId: r.sourcePlayerId,
  targetPlayerId: r.targetPlayerId,
  requestedBy: r.requestedBy,
  requestedByRole: r.requestedByRole,
  status: r.status,
  reason: r.reason ?? null,
  reviewedBy: r.reviewedBy ?? null,
  reviewedAt: toDate(r.reviewedAt) ?? null,
  completedAt: toDate(r.completedAt) ?? null,
  createdAt: toDate(r.createdAt) ?? new Date(),
  updatedAt: toDate(r.updatedAt) ?? new Date(),
  conflictingUserIds: r.conflictingUserIds,
  conflictOverrideConfirmed: r.conflictOverrideConfirmed,
});

export const useMergeRequestsStore = defineStore('mergeRequests', () => {
  const requests = ref<MergeRequest[]>([]);
  const loading = ref(false);
  const error = ref<string | null>(null);

  const requestMerge = async (input: RequestMergeInput): Promise<string> => {
    try {
      const created = await call(
        api.POST('/merge-requests', {
          params: { header: { 'Idempotency-Key': newIdempotencyKey() } },
          body: {
            sourcePlayerId: input.sourcePlayerId,
            targetPlayerId: input.targetPlayerId,
            ...(input.reason ? { reason: input.reason } : {}),
          },
        }),
        { toast: 'Failed to request the merge' },
      );
      requests.value = [mapMergeRequest(created), ...requests.value.filter((r) => r.id !== created.id)];
      return created.id;
    } catch (err) {
      error.value = 'Failed to create merge request';
      logger.error('Error creating merge request:', err);
      throw err;
    }
  };

  const reviewRequest = async (
    requestId: string,
    decision: 'approved' | 'rejected',
    _reviewedBy?: string,
    options: { note?: string; conflictOverrideConfirmed?: boolean } = {}
  ): Promise<void> => {
    try {
      const params = { path: { mergeRequestId: requestId }, header: { 'Idempotency-Key': newIdempotencyKey() } };
      const body = {
        ...(options.note ? { note: options.note } : {}),
        ...(options.conflictOverrideConfirmed !== undefined ? { conflictOverrideConfirmed: options.conflictOverrideConfirmed } : {}),
      };
      const updated = decision === 'approved'
        ? await call(api.POST('/merge-requests/{mergeRequestId}/approve', { params, body }), { toast: 'Failed to approve the merge' })
        : await call(api.POST('/merge-requests/{mergeRequestId}/reject', { params, body }), { toast: 'Failed to reject the merge' });
      requests.value = requests.value.map((r) => (r.id === requestId ? mapMergeRequest(updated) : r));
    } catch (err) {
      error.value = 'Failed to review merge request';
      logger.error('Error reviewing merge request:', err);
      throw err;
    }
  };

  /** Starts the merge of an approved request. The server finishes it asynchronously. */
  const executeRequest = async (requestId: string): Promise<void> => {
    try {
      await call(
        api.POST('/merge-requests/{mergeRequestId}/execute', {
          params: { path: { mergeRequestId: requestId }, header: { 'Idempotency-Key': newIdempotencyKey() } },
        }),
        { toast: 'Failed to merge the players' },
      );
    } catch (err) {
      error.value = 'Failed to execute merge request';
      logger.error('Error executing merge request:', err);
      throw err;
    }
  };

  const fetchPendingRequests = async (): Promise<void> => {
    loading.value = true;
    error.value = null;
    try {
      const items = await collectPages((cursor) =>
        call(api.GET('/merge-requests', { params: { query: { status: 'pending', limit: 100, cursor } } }), { toast: false }),
      );
      requests.value = items.map(mapMergeRequest);
    } catch (err) {
      error.value = 'Failed to fetch merge requests';
      logger.error('Error fetching pending merge requests:', err);
      throw err;
    } finally {
      loading.value = false;
    }
  };

  return {
    requests,
    loading,
    error,
    requestMerge,
    reviewRequest,
    executeRequest,
    fetchPendingRequests,
  };
});
