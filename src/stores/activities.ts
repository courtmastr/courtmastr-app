// Tournament Activity Store - the staff activity feed (GET /tournaments/{id}/activities).
// Entries are written by the server with the command that caused them (SEC-12: no client create), so the SPA only
// reads them: a fetch, then a refetch every 30 s while a view is subscribed (ADR-001 4.5).
import { defineStore } from 'pinia';
import { ref, computed } from 'vue';
import { api, call, toDate, type Schema } from '@/services/api';
import { logger } from '@/utils/logger';

const REFRESH_MS = 30_000;

export type ActivityType =
  | 'match_completed'
  | 'match_started'
  | 'match_ready'
  | 'court_assigned'
  | 'court_maintenance'
  | 'court_available'
  | 'match_reassigned'
  | 'bracket_generated'
  | 'tournament_started'
  | 'announcement';

export interface TournamentActivity {
  id: string;
  tournamentId: string;
  type: ActivityType;
  message: string;
  details?: {
    matchId?: string;
    courtId?: string;
    courtName?: string;
    participant1Name?: string;
    participant2Name?: string;
    winnerName?: string;
    score?: string;
    categoryName?: string;
    oldCourtName?: string;
    newCourtName?: string;
  };
  createdAt: Date;
}

const mapActivity = (a: Schema<'TournamentActivity'>): TournamentActivity => ({
  id: a.id,
  tournamentId: a.tournamentId,
  type: a.type as ActivityType,
  message: a.message,
  details: a.details,
  createdAt: toDate(a.createdAt) ?? new Date(),
});

export const useActivityStore = defineStore('activities', () => {
  // State
  const activities = ref<TournamentActivity[]>([]);
  const loading = ref(false);
  const error = ref<string | null>(null);

  let refreshTimer: ReturnType<typeof setInterval> | null = null;

  // Getters
  const recentActivities = computed(() =>
    activities.value.slice(0, 20)
  );

  const matchActivities = computed(() =>
    activities.value.filter((a) =>
      ['match_completed', 'match_started', 'match_ready'].includes(a.type)
    )
  );

  const courtActivities = computed(() =>
    activities.value.filter((a) =>
      ['court_assigned', 'court_maintenance', 'court_available', 'match_reassigned'].includes(a.type)
    )
  );

  // Fetch activities for a tournament
  async function fetchActivities(tournamentId: string, maxResults = 50): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
      const page = await call(
        api.GET('/tournaments/{tournamentId}/activities', {
          params: { path: { tournamentId }, query: { limit: Math.min(Math.max(maxResults, 1), 100) } },
        }),
        { toast: false },
      );
      activities.value = page.items.map(mapActivity);
    } catch (err) {
      logger.error('Error fetching activities:', err);
      error.value = 'Failed to load activities';
    } finally {
      loading.value = false;
    }
  }

  // Keep the feed fresh while a view shows it.
  function subscribeActivities(tournamentId: string, maxResults = 50): void {
    unsubscribe();
    void fetchActivities(tournamentId, maxResults);
    refreshTimer = setInterval(() => void fetchActivities(tournamentId, maxResults), REFRESH_MS);
  }

  // Cleanup subscription
  function unsubscribe(): void {
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
  }

  // Clear activities
  function clearActivities(): void {
    activities.value = [];
  }

  return {
    // State
    activities,
    loading,
    error,
    // Getters
    recentActivities,
    matchActivities,
    courtActivities,
    // Actions
    fetchActivities,
    subscribeActivities,
    unsubscribe,
    clearActivities,
  };
});
