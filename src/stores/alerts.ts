// Live Ops Alerts Store - operational alerts for tournament management (GET/POST/PATCH /tournaments/{id}/alerts).
// Alerts are fetched, then refetched every 30 s while subscribed (ADR-001 4.5).
import { defineStore } from 'pinia';
import { ref, computed } from 'vue';
import { api, call, newIdempotencyKey, toDate, type Schema } from '@/services/api';
import { logger } from '@/utils/logger';

const REFRESH_MS = 30_000;

export type AlertSeverity = 'critical' | 'warning' | 'info';
export type AlertCategory = 'court' | 'match' | 'schedule' | 'registration' | 'system';
export type AlertStatus = 'active' | 'acknowledged' | 'resolved';

export interface LiveOpsAlert {
  id: string;
  tournamentId: string;
  severity: AlertSeverity;
  category: AlertCategory;
  title: string;
  message: string;
  details?: Record<string, unknown>;
  status: AlertStatus;
  acknowledgedBy?: string;
  acknowledgedAt?: Date;
  resolvedBy?: string;
  resolvedAt?: Date;
  autoResolve?: boolean;
  createdAt: Date;
}

type AlertDetails = NonNullable<Schema<'LiveOpsAlertCreate'>['details']>;

const toLiveOpsAlert = (a: Schema<'LiveOpsAlert'>): LiveOpsAlert => ({
  id: a.id,
  tournamentId: a.tournamentId,
  severity: a.severity,
  category: a.category,
  title: a.title,
  message: a.message ?? '',
  details: a.details,
  status: a.status,
  acknowledgedBy: a.acknowledgedBy,
  acknowledgedAt: toDate(a.acknowledgedAt),
  resolvedBy: a.resolvedBy,
  resolvedAt: toDate(a.resolvedAt),
  createdAt: toDate(a.createdAt) ?? new Date(),
});

/** Alert details are flat scalars on the API; anything else is dropped. */
const flatDetails = (details: Record<string, unknown> | undefined): AlertDetails | undefined => {
  if (!details) return undefined;
  const out: AlertDetails = {};
  for (const [key, value] of Object.entries(details)) {
    if (value === null || typeof value === 'number' || typeof value === 'boolean') out[key] = value;
    else if (typeof value === 'string') out[key] = value.slice(0, 500);
  }
  return out;
};

export const useAlertsStore = defineStore('alerts', () => {
  // State
  const alerts = ref<LiveOpsAlert[]>([]);
  const loading = ref(false);
  const error = ref<string | null>(null);
  const isSubscribed = ref(false);

  let refreshTimer: ReturnType<typeof setInterval> | null = null;

  // Getters
  const activeAlerts = computed(() =>
    alerts.value.filter((a) => a.status === 'active')
  );

  const criticalAlerts = computed(() =>
    alerts.value.filter((a) => a.severity === 'critical' && a.status === 'active')
  );

  const warningAlerts = computed(() =>
    alerts.value.filter((a) => a.severity === 'warning' && a.status === 'active')
  );

  const infoAlerts = computed(() =>
    alerts.value.filter((a) => a.severity === 'info' && a.status === 'active')
  );

  const alertsByCategory = computed(() => {
    const grouped: Record<AlertCategory, LiveOpsAlert[]> = {
      court: [],
      match: [],
      schedule: [],
      registration: [],
      system: [],
    };
    for (const alert of activeAlerts.value) {
      grouped[alert.category].push(alert);
    }
    return grouped;
  });

  const hasCriticalAlerts = computed(() => criticalAlerts.value.length > 0);

  const alertCount = computed(() => activeAlerts.value.length);

  // Fetch alerts for a tournament
  async function fetchAlerts(
    tournamentId: string,
    options: {
      maxResults?: number;
      severity?: AlertSeverity;
      category?: AlertCategory;
      status?: AlertStatus;
    } = {}
  ): Promise<void> {
    loading.value = true;
    error.value = null;

    try {
      const page = await call(
        api.GET('/tournaments/{tournamentId}/alerts', {
          params: {
            path: { tournamentId },
            query: {
              limit: Math.min(options.maxResults ?? 50, 100),
              ...(options.severity ? { severity: options.severity } : {}),
              ...(options.category ? { category: options.category } : {}),
              ...(options.status ? { status: options.status } : {}),
            },
          },
        }),
        { toast: false },
      );
      alerts.value = page.items.map(toLiveOpsAlert);
    } catch (err) {
      logger.error('Error fetching alerts:', err);
      error.value = 'Failed to load alerts';
    } finally {
      loading.value = false;
    }
  }

  // Keep alerts fresh while a view shows them.
  function subscribeAlerts(tournamentId: string, maxResults = 50): void {
    unsubscribe();
    isSubscribed.value = true;
    void fetchAlerts(tournamentId, { maxResults });
    refreshTimer = setInterval(() => void fetchAlerts(tournamentId, { maxResults }), REFRESH_MS);
  }

  // Create a new alert
  async function createAlert(
    tournamentId: string,
    alert: Omit<LiveOpsAlert, 'id' | 'createdAt' | 'status' | 'acknowledgedBy' | 'acknowledgedAt' | 'resolvedBy' | 'resolvedAt'>
  ): Promise<string> {
    try {
      const created = await call(
        api.POST('/tournaments/{tournamentId}/alerts', {
          params: { path: { tournamentId }, header: { 'Idempotency-Key': newIdempotencyKey() } },
          body: {
            severity: alert.severity,
            category: alert.category,
            title: alert.title.slice(0, 120),
            ...(alert.message ? { message: alert.message.slice(0, 1000) } : {}),
            ...(alert.details ? { details: flatDetails(alert.details) } : {}),
          },
        }),
        { toast: 'Failed to raise alert' },
      );
      alerts.value = [toLiveOpsAlert(created), ...alerts.value.filter((a) => a.id !== created.id)];
      return created.id;
    } catch (err) {
      logger.error('Error creating alert:', err);
      throw err;
    }
  }

  // Acknowledge an alert
  async function acknowledgeAlert(
    tournamentId: string,
    alertId: string,
    _userId?: string
  ): Promise<void> {
    try {
      const updated = await call(
        api.PATCH('/tournaments/{tournamentId}/alerts/{alertId}', {
          params: { path: { tournamentId, alertId } },
          body: { status: 'acknowledged' },
        }),
        { toast: 'Failed to update alert' },
      );
      alerts.value = alerts.value.map((a) => (a.id === alertId ? toLiveOpsAlert(updated) : a));
    } catch (err) {
      logger.error('Error updating alert:', err);
      throw err;
    }
  }


  // Resolve an alert
  async function resolveAlert(
    tournamentId: string,
    alertId: string,
    _userId?: string
  ): Promise<void> {
    try {
      const updated = await call(
        api.PATCH('/tournaments/{tournamentId}/alerts/{alertId}', {
          params: { path: { tournamentId, alertId } },
          body: { status: 'resolved' },
        }),
        { toast: 'Failed to update alert' },
      );
      alerts.value = alerts.value.map((a) => (a.id === alertId ? toLiveOpsAlert(updated) : a));
    } catch (err) {
      logger.error('Error updating alert:', err);
      throw err;
    }
  }


  // Helper functions for common alert types

  async function alertCourtMaintenance(
    tournamentId: string,
    courtName: string,
    reason?: string
  ): Promise<string> {
    return createAlert(tournamentId, {
      tournamentId,
      severity: 'warning',
      category: 'court',
      title: `Court ${courtName} Under Maintenance`,
      message: reason || `Court ${courtName} has been taken out of service for maintenance.`,
      details: { courtName, reason },
    });
  }

  async function alertLongMatch(
    tournamentId: string,
    matchId: string,
    participant1Name: string,
    participant2Name: string,
    courtName: string,
    durationMinutes: number
  ): Promise<string> {
    return createAlert(tournamentId, {
      tournamentId,
      severity: durationMinutes > 90 ? 'critical' : 'warning',
      category: 'match',
      title: 'Long Running Match',
      message: `${participant1Name} vs ${participant2Name} on ${courtName} has been running for ${durationMinutes} minutes.`,
      details: { matchId, participant1Name, participant2Name, courtName, durationMinutes },
    });
  }

  async function alertScheduleConflict(
    tournamentId: string,
    matchId: string,
    conflictDetails: string
  ): Promise<string> {
    return createAlert(tournamentId, {
      tournamentId,
      severity: 'critical',
      category: 'schedule',
      title: 'Schedule Conflict Detected',
      message: conflictDetails,
      details: { matchId, conflictDetails },
    });
  }

  async function alertRegistrationPending(
    tournamentId: string,
    count: number
  ): Promise<string> {
    return createAlert(tournamentId, {
      tournamentId,
      severity: count > 10 ? 'warning' : 'info',
      category: 'registration',
      title: 'Pending Registrations',
      message: `${count} registration${count === 1 ? '' : 's'} awaiting approval.`,
      details: { pendingCount: count },
    });
  }

  async function alertCourtAvailable(
    tournamentId: string,
    courtName: string
  ): Promise<string> {
    return createAlert(tournamentId, {
      tournamentId,
      severity: 'info',
      category: 'court',
      title: `Court ${courtName} Available`,
      message: `Court ${courtName} is now available for matches.`,
      details: { courtName },
      autoResolve: true,
    });
  }

  async function alertMatchReady(
    tournamentId: string,
    matchId: string,
    participant1Name: string,
    participant2Name: string,
    courtName: string
  ): Promise<string> {
    return createAlert(tournamentId, {
      tournamentId,
      severity: 'info',
      category: 'match',
      title: 'Match Ready to Start',
      message: `${participant1Name} vs ${participant2Name} assigned to ${courtName}.`,
      details: { matchId, participant1Name, participant2Name, courtName },
      autoResolve: true,
    });
  }

  async function alertSystemError(
    tournamentId: string,
    errorMessage: string,
    context?: Record<string, unknown>
  ): Promise<string> {
    return createAlert(tournamentId, {
      tournamentId,
      severity: 'critical',
      category: 'system',
      title: 'System Error',
      message: errorMessage,
      details: context,
    });
  }

  // Cleanup subscription
  function unsubscribe(): void {
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
    isSubscribed.value = false;
  }

  // Clear alerts
  function clearAlerts(): void {
    alerts.value = [];
  }

  return {
    // State
    alerts,
    loading,
    error,
    isSubscribed,
    // Getters
    activeAlerts,
    criticalAlerts,
    warningAlerts,
    infoAlerts,
    alertsByCategory,
    hasCriticalAlerts,
    alertCount,
    // Actions
    fetchAlerts,
    subscribeAlerts,
    createAlert,
    acknowledgeAlert,
    resolveAlert,
    alertCourtMaintenance,
    alertLongMatch,
    alertScheduleConflict,
    alertRegistrationPending,
    alertCourtAvailable,
    alertMatchReady,
    alertSystemError,
    unsubscribe,
    clearAlerts,
  };
});
