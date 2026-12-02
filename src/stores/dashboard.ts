// Dashboard Store — the org dashboard counters and recent activity (GET /orgs/{orgId}/dashboard) plus the org
// player count (GET /orgs/{orgId}/players). The org is the user's active org, else their first org membership.
import { defineStore } from 'pinia';
import { ref } from 'vue';
import { useAuthStore } from '@/stores/auth';
import { ORG_PLAYERS_PAGE } from '@/stores/players';
import { api, call, collectPages, toDate } from '@/services/api';
import { logger } from '@/utils/logger';

export interface ActivityItem {
  id: string;
  type: string;
  message: string;
  createdAt: Date;
  tournamentId?: string;
}

export const useDashboardStore = defineStore('dashboard', () => {
  const pendingRegistrationCount = ref(0);
  const totalPlayerCount = ref(0);
  const recentActivity = ref<ActivityItem[]>([]);
  const loading = ref(false);

  const currentOrgId = (): string | null => {
    const authStore = useAuthStore();
    return authStore.currentUser?.activeOrgId ?? authStore.orgMemberships[0]?.orgId ?? null;
  };

  const fetchDashboard = async (orgId: string): Promise<void> => {
    try {
      const dashboard = await call(api.GET('/orgs/{orgId}/dashboard', { params: { path: { orgId } } }), { toast: false });
      pendingRegistrationCount.value = dashboard.pendingRegistrations ?? 0;
      recentActivity.value = (dashboard.recentActivities ?? []).map((a) => ({
        id: a.id,
        type: a.type,
        message: a.message,
        tournamentId: a.tournamentId,
        createdAt: toDate(a.createdAt) ?? new Date(),
      }));
    } catch (err) {
      logger.error('Error fetching dashboard counts:', err);
    }
  };

  const fetchPlayerCount = async (orgId: string): Promise<void> => {
    try {
      const players = await collectPages((cursor) =>
        call(api.GET('/orgs/{orgId}/players', { params: { path: { orgId }, query: { cursor, limit: ORG_PLAYERS_PAGE } } }), { toast: false }),
      );
      totalPlayerCount.value = players.length;
    } catch (err) {
      logger.error('Error fetching dashboard player count:', err);
    }
  };

  const refresh = async (): Promise<void> => {
    const orgId = currentOrgId();
    if (!orgId) {
      pendingRegistrationCount.value = 0;
      totalPlayerCount.value = 0;
      recentActivity.value = [];
      return;
    }
    loading.value = true;
    try {
      await Promise.all([fetchDashboard(orgId), fetchPlayerCount(orgId)]);
    } finally {
      loading.value = false;
    }
  };

  return {
    pendingRegistrationCount,
    totalPlayerCount,
    recentActivity,
    loading,
    refresh,
  };
});
