// Audit Trail Store - the tournament audit log (GET /tournaments/{id}/audit-logs).
// Entries are written only by the server, in the same transaction as the command they record (ADR-001), so the
// SPA has no write path. The log is fetched, then refetched every 30 s while the audit view is open (ADR-001 4.5).
import { defineStore } from 'pinia';
import { ref, computed } from 'vue';
import { api, call, collectPages, toDate, toIso, type Schema } from '@/services/api';
import { logger } from '@/utils/logger';

const REFRESH_MS = 30_000;

export type AuditActionType = Schema<'AuditAction'>;
export type AuditTargetType = Schema<'AuditEntityType'>;

export interface AuditRecord {
  id: string;
  tournamentId: string;
  action: AuditActionType;
  actorId: string;
  actorEmail: string;
  actorName: string;
  targetId?: string;
  targetType?: AuditTargetType;
  targetName?: string;
  details: Record<string, unknown>;
  previousValues?: Record<string, unknown>;
  newValues?: Record<string, unknown>;
  description?: string;
  actorPhotoUrl?: string;
  actorRole?: string;
  createdAt: Date;
}

const toAuditRecord = (a: Schema<'AuditLog'>): AuditRecord => ({
  id: a.id,
  tournamentId: a.tournamentId,
  action: a.action,
  actorId: a.actorId,
  actorEmail: '',
  actorName: a.actorName,
  actorRole: a.actorRole,
  targetId: a.entityId,
  targetType: a.entityType,
  targetName: a.entityName,
  details: a.metadata ?? {},
  previousValues: a.before,
  newValues: a.after,
  description: a.description,
  createdAt: toDate(a.createdAt) ?? new Date(),
});

export const useAuditStore = defineStore('audit', () => {
  // State
  const auditLogs = ref<AuditRecord[]>([]);
  const loading = ref(false);
  const error = ref<string | null>(null);

  let refreshTimer: ReturnType<typeof setInterval> | null = null;

  // Getters
  const recentLogs = computed(() => auditLogs.value.slice(0, 50));

  const logsByAction = computed(() => {
    const grouped: Record<string, AuditRecord[]> = {};
    for (const log of auditLogs.value) {
      (grouped[log.action] ??= []).push(log);
    }
    return grouped;
  });

  const logsByActor = computed(() => {
    const grouped: Record<string, AuditRecord[]> = {};
    for (const log of auditLogs.value) {
      (grouped[log.actorId] ??= []).push(log);
    }
    return grouped;
  });

  // Fetch audit logs for a tournament
  async function fetchAuditLogs(
    tournamentId: string,
    options: {
      maxResults?: number;
      action?: AuditActionType;
      actorId?: string;
      startDate?: Date;
      endDate?: Date;
    } = {}
  ): Promise<void> {
    loading.value = true;
    error.value = null;
    const maxResults = options.maxResults ?? 100;
    try {
      const items = await collectPages(async (cursor) => call(
        api.GET('/tournaments/{tournamentId}/audit-logs', {
          params: {
            path: { tournamentId },
            query: {
              limit: Math.min(maxResults, 100),
              ...(cursor ? { cursor } : {}),
              ...(options.action ? { action: options.action } : {}),
              ...(options.actorId ? { actorId: options.actorId } : {}),
              ...(options.startDate ? { from: toIso(options.startDate) } : {}),
              ...(options.endDate ? { to: toIso(options.endDate) } : {}),
            },
          },
        }),
        { toast: false },
      ), Math.max(1, Math.ceil(maxResults / 100)));
      auditLogs.value = items.slice(0, maxResults).map(toAuditRecord);
    } catch (err) {
      logger.error('Error fetching audit logs:', err);
      error.value = 'Failed to load audit logs';
    } finally {
      loading.value = false;
    }
  }

  // Keep the log fresh while the audit view is open.
  function subscribeAuditLogs(tournamentId: string, maxResults = 50): void {
    unsubscribe();
    void fetchAuditLogs(tournamentId, { maxResults });
    refreshTimer = setInterval(() => void fetchAuditLogs(tournamentId, { maxResults }), REFRESH_MS);
  }

  // Cleanup subscription
  function unsubscribe(): void {
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
  }

  // Clear logs
  function clearLogs(): void {
    auditLogs.value = [];
  }

  return {
    // State
    auditLogs,
    loading,
    error,
    // Getters
    recentLogs,
    logsByAction,
    logsByActor,
    // Actions
    fetchAuditLogs,
    subscribeAuditLogs,
    unsubscribe,
    clearLogs,
  };
});
