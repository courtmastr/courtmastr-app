import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { apiOk, page } from '@tests/setup/mockApi';

const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), PUT: vi.fn(), PATCH: vi.fn(), DELETE: vi.fn() }));

vi.mock('@/services/api', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/services/api')>()), api }));

import { useNotificationStore } from '@/stores/notifications';
import { useActivityStore } from '@/stores/activities';
import { useAlertsStore } from '@/stores/alerts';
import { useAuditStore } from '@/stores/audit';

// Each ops feed is one API list; the stores refetch them on a timer instead of holding Firestore listeners.
const responses: Record<string, unknown> = {
  '/me/notifications': page([{
    id: 'n1', userId: 'user-1', type: 'announcement', title: 'Heads up', message: 'Court 1 is ready', read: false,
    createdAt: '2026-02-27T10:00:00.000Z',
  }]),
  '/tournaments/{tournamentId}/activities': page([{
    id: 'a1', tournamentId: 't1', type: 'match_started', message: 'Match started', createdAt: '2026-02-27T10:01:00.000Z',
  }]),
  '/tournaments/{tournamentId}/alerts': page([{
    id: 'al1', tournamentId: 't1', severity: 'critical', category: 'system', title: 'System error',
    message: 'Feed lag detected', status: 'active', createdAt: '2026-02-27T10:02:00.000Z',
  }]),
  '/tournaments/{tournamentId}/audit-logs': page([{
    id: 'au1', tournamentId: 't1', action: 'match.completed', actorId: 'uid-1', actorName: 'Admin User',
    createdAt: '2026-02-27T10:03:00.000Z',
  }]),
};

describe('ops stores integration', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.useFakeTimers();
    Object.values(api).forEach((fn) => fn.mockReset());
    api.GET.mockImplementation((path: string) => Promise.resolve(apiOk(responses[path] ?? page([]))));
  });

  afterEach(() => {
    useNotificationStore().unsubscribe();
    useActivityStore().unsubscribe();
    useAlertsStore().unsubscribe();
    useAuditStore().unsubscribe();
    vi.useRealTimers();
  });

  it('loads notification, activity, alert, and audit feeds from the API and keeps them polled', async () => {
    const notificationStore = useNotificationStore();
    const activityStore = useActivityStore();
    const alertsStore = useAlertsStore();
    const auditStore = useAuditStore();

    notificationStore.subscribeNotifications('user-1');
    activityStore.subscribeActivities('t1', 40);
    alertsStore.subscribeAlerts('t1', 20);
    auditStore.subscribeAuditLogs('t1', 20);
    await vi.advanceTimersByTimeAsync(0);

    expect(notificationStore.notifications).toHaveLength(1);
    expect(notificationStore.unreadCount).toBe(1);
    expect(activityStore.recentActivities).toHaveLength(1);
    expect(alertsStore.alertCount).toBe(1);
    expect(alertsStore.hasCriticalAlerts).toBe(true);
    expect(auditStore.recentLogs).toHaveLength(1);
    expect(api.GET).toHaveBeenCalledTimes(4);

    await vi.advanceTimersByTimeAsync(30_000);
    // activities, alerts and audit refetch every 30 s; notifications every minute.
    expect(api.GET).toHaveBeenCalledTimes(7);
  });
});
