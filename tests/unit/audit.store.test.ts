import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { apiOk, page } from '../setup/mockApi';

const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), PUT: vi.fn(), PATCH: vi.fn(), DELETE: vi.fn() }));

vi.mock('@/services/api', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/services/api')>()), api }));

import { useAuditStore } from '@/stores/audit';

const log = (id: string, action: string, actorId: string) => ({
  id,
  tournamentId: 't1',
  action,
  actorId,
  actorName: `Actor ${actorId}`,
  actorRole: 'organizer',
  entityId: 'm1',
  entityType: 'match',
  metadata: { score: '21-18' },
  before: { status: 'in_progress' },
  after: { status: 'completed' },
  createdAt: '2026-02-27T10:00:00.000Z',
});

describe('audit store', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    Object.values(api).forEach((fn) => fn.mockReset());
  });

  it('maps server-written audit entries onto the audit record shape', async () => {
    api.GET.mockResolvedValue(apiOk(page([log('l1', 'match.completed', 'u1'), log('l2', 'check_in', 'u2')])));
    const store = useAuditStore();

    await store.fetchAuditLogs('t1');

    expect(store.auditLogs[0]).toMatchObject({
      id: 'l1',
      action: 'match.completed',
      actorId: 'u1',
      actorName: 'Actor u1',
      targetId: 'm1',
      targetType: 'match',
      details: { score: '21-18' },
      previousValues: { status: 'in_progress' },
      newValues: { status: 'completed' },
    });
    expect(store.auditLogs[0].createdAt).toBeInstanceOf(Date);
    expect(Object.keys(store.logsByAction)).toEqual(['match.completed', 'check_in']);
    expect(Object.keys(store.logsByActor)).toEqual(['u1', 'u2']);
  });

  it('passes action, actor and date filters to the API', async () => {
    api.GET.mockResolvedValue(apiOk(page([])));
    const store = useAuditStore();

    await store.fetchAuditLogs('t1', {
      maxResults: 25,
      action: 'match.corrected',
      actorId: 'uid-1',
      startDate: new Date('2026-02-27T00:00:00.000Z'),
    });

    expect(api.GET).toHaveBeenCalledWith('/tournaments/{tournamentId}/audit-logs', {
      params: {
        path: { tournamentId: 't1' },
        query: { limit: 25, action: 'match.corrected', actorId: 'uid-1', from: '2026-02-27T00:00:00.000Z' },
      },
    });
  });

  it('keeps an error message when the log cannot load', async () => {
    api.GET.mockRejectedValue(new Error('forbidden'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = useAuditStore();

    await store.fetchAuditLogs('t1');

    expect(store.error).toBe('Failed to load audit logs');
    expect(store.loading).toBe(false);
  });
});
