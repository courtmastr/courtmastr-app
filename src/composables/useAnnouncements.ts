// Tournament announcements for staff (/tournaments/{id}/announcements). Public pages read the published list from
// the read model instead (usePublicTournamentStore). Announcements are fetched, then refetched every 30 s while
// subscribed (ADR-001 4.5).
import { ref, computed } from 'vue';
import { api, call, collectPages, newIdempotencyKey, toDate, type Schema } from '@/services/api';
import { logger } from '@/utils/logger';

const REFRESH_MS = 30_000;

export interface Announcement {
  id: string;
  tournamentId: string;
  text: string;
  order: number;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const mapAnnouncement = (a: Schema<'Announcement'>): Announcement => ({
  id: a.id,
  tournamentId: a.tournamentId,
  text: a.text,
  order: a.order,
  isActive: a.isActive,
  createdAt: toDate(a.createdAt) ?? new Date(),
  updatedAt: toDate(a.updatedAt) ?? new Date(),
});

export function useAnnouncements() {
  const announcements = ref<Announcement[]>([]);
  const loading = ref(false);
  const error = ref<string | null>(null);

  let refreshTimer: ReturnType<typeof setInterval> | null = null;

  const activeAnnouncements = computed(() =>
    announcements.value
      .filter((a) => a.isActive)
      .sort((a, b) => a.order - b.order)
  );

  async function fetchAnnouncements(tournamentId: string): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
      const items = await collectPages((cursor) =>
        call(api.GET('/tournaments/{tournamentId}/announcements', { params: { path: { tournamentId }, query: { cursor, limit: 100 } } }), { toast: false }),
      );
      announcements.value = items.map(mapAnnouncement).sort((a, b) => a.order - b.order);
    } catch (err) {
      logger.error('Error fetching announcements:', err);
      error.value = 'Failed to load announcements';
    } finally {
      loading.value = false;
    }
  }

  function subscribeAnnouncements(tournamentId: string): void {
    if (refreshTimer) return;
    void fetchAnnouncements(tournamentId);
    refreshTimer = setInterval(() => void fetchAnnouncements(tournamentId), REFRESH_MS);
  }

  function unsubscribeAll(): void {
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
  }

  async function addAnnouncement(tournamentId: string, text: string): Promise<string> {
    loading.value = true;
    error.value = null;
    try {
      const created = await call(
        api.POST('/tournaments/{tournamentId}/announcements', {
          params: { path: { tournamentId }, header: { 'Idempotency-Key': newIdempotencyKey() } },
          body: { text, isActive: true },
        }),
        { toast: 'Failed to add announcement' },
      );
      announcements.value = [...announcements.value, mapAnnouncement(created)];
      return created.id;
    } catch (err) {
      logger.error('Error adding announcement:', err);
      error.value = 'Failed to add announcement';
      throw err;
    } finally {
      loading.value = false;
    }
  }

  async function updateAnnouncement(
    tournamentId: string,
    announcementId: string,
    updates: Partial<Pick<Announcement, 'text' | 'isActive'>>
  ): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
      const updated = await call(
        api.PATCH('/tournaments/{tournamentId}/announcements/{announcementId}', {
          params: { path: { tournamentId, announcementId } },
          body: updates,
        }),
        { toast: 'Failed to update announcement' },
      );
      announcements.value = announcements.value.map((a) => (a.id === announcementId ? mapAnnouncement(updated) : a));
    } catch (err) {
      logger.error('Error updating announcement:', err);
      error.value = 'Failed to update announcement';
      throw err;
    } finally {
      loading.value = false;
    }
  }

  async function deleteAnnouncement(tournamentId: string, announcementId: string): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
      await call(
        api.DELETE('/tournaments/{tournamentId}/announcements/{announcementId}', { params: { path: { tournamentId, announcementId } } }),
        { toast: 'Failed to delete announcement' },
      );
      announcements.value = announcements.value.filter((a) => a.id !== announcementId);
    } catch (err) {
      logger.error('Error deleting announcement:', err);
      error.value = 'Failed to delete announcement';
      throw err;
    } finally {
      loading.value = false;
    }
  }

  async function reorderAnnouncements(tournamentId: string, orderedIds: string[]): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
      const ordered = await call(
        api.PUT('/tournaments/{tournamentId}/announcements/order', {
          params: { path: { tournamentId } },
          body: { announcementIds: orderedIds },
        }),
        { toast: 'Failed to reorder announcements' },
      );
      announcements.value = ordered.map(mapAnnouncement).sort((a, b) => a.order - b.order);
    } catch (err) {
      logger.error('Error reordering announcements:', err);
      error.value = 'Failed to reorder announcements';
      throw err;
    } finally {
      loading.value = false;
    }
  }

  return {
    announcements,
    activeAnnouncements,
    loading,
    error,
    fetchAnnouncements,
    subscribeAnnouncements,
    unsubscribeAll,
    addAnnouncement,
    updateAnnouncement,
    deleteAnnouncement,
    reorderAnnouncements,
  };
}
