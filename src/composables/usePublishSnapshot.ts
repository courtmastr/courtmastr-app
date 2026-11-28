/**
 * usePublishSnapshot
 *
 * Asks the server to build and publish the tournament's public snapshot (POST /tournaments/{id}/public-snapshot).
 * The server builds it from the public projections and writes it behind CloudFront, so the client never uploads
 * tournament data (SEC-11). The public page (/t/:slug) then reads the snapshot read model.
 */

import { ref, type Ref } from 'vue';
import { api, call, newIdempotencyKey } from '@/services/api';

export function usePublishSnapshot(): {
  publishing: Ref<boolean>;
  error: Ref<string | null>;
  publishSnapshot: (tournamentId: string) => Promise<string>;
} {
  const publishing = ref(false);
  const error = ref<string | null>(null);

  /** Publishes the snapshot and returns its public URL. */
  async function publishSnapshot(tournamentId: string): Promise<string> {
    publishing.value = true;
    error.value = null;
    try {
      const { data, error: problem, response } = await api.POST('/tournaments/{tournamentId}/public-snapshot', {
        params: { path: { tournamentId }, header: { 'Idempotency-Key': newIdempotencyKey() } },
      });
      // 202: the server publishes asynchronously; the page picks the snapshot up when it lands.
      if (response.status === 202) return '';
      const result = await call(Promise.resolve({ data, error: problem, response }), { toast: false });
      return result && 'url' in result ? result.url : '';
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Failed to publish';
      throw e;
    } finally {
      publishing.value = false;
    }
  }

  return { publishing, error, publishSnapshot };
}
