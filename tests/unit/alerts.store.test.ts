import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { apiOk, page } from '../setup/mockApi';

const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), PUT: vi.fn(), PATCH: vi.fn(), DELETE: vi.fn() }));

vi.mock('@/services/api', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/services/api')>()), api }));

import { useAlertsStore } from '@/stores/alerts';

interface AlertBody {
  severity: string;
  category: string;
  title: string;
  message?: string;
  details?: Record<string, unknown>;
}

const alertFrom = (id: string, body: AlertBody, status = 'active') => ({
  id,
  tournamentId: 't1',
  ...body,
  status,
  createdAt: '2026-02-27T10:00:00.000Z',
});

describe('alerts store', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    Object.values(api).forEach((fn) => fn.mockReset());
    let n = 0;
    api.POST.mockImplementation((_path: string, init: { body: AlertBody }) => {
      n += 1;
      return Promise.resolve(apiOk(alertFrom(`a-${n}`, init.body), 201));
    });
  });

  afterEach(() => {
    useAlertsStore().unsubscribe();
    vi.useRealTimers();
  });

  it('escalates long-match alerts to critical when duration exceeds 90 minutes', async () => {
    const store = useAlertsStore();

    await store.alertLongMatch('t1', 'm1', 'Alice', 'Bob', 'Court 1', 91);
    await store.alertLongMatch('t1', 'm2', 'Carol', 'Dina', 'Court 2', 90);

    expect(api.POST).toHaveBeenNthCalledWith(1, '/tournaments/{tournamentId}/alerts', expect.objectContaining({
      body: expect.objectContaining({ severity: 'critical', category: 'match' }),
    }));
    expect(api.POST).toHaveBeenNthCalledWith(2, '/tournaments/{tournamentId}/alerts', expect.objectContaining({
      body: expect.objectContaining({
        severity: 'warning',
        category: 'match',
        details: expect.objectContaining({ matchId: 'm2', durationMinutes: 90 }),
      }),
    }));
    const firstCall = api.POST.mock.calls[0][1] as { params: { header: Record<string, string> } };
    expect(firstCall.params.header['Idempotency-Key']).toBeTruthy();
    expect(store.activeAlerts.map((a) => a.id)).toEqual(['a-2', 'a-1']);
  });

  it('refetches while subscribed and keeps the error when a refetch fails', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    api.GET.mockResolvedValueOnce(apiOk(page([alertFrom('a1', { severity: 'info', category: 'court', title: 'Court 1 Available' })])))
      .mockRejectedValueOnce(new Error('offline'));
    const store = useAlertsStore();

    store.subscribeAlerts('t1', 20);
    expect(store.isSubscribed).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(store.alerts).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(store.error).toBe('Failed to load alerts');
    expect(store.alerts).toHaveLength(1);

    store.unsubscribe();
    expect(store.isSubscribed).toBe(false);
  });

  it('passes severity, category, status and limit filters to the API', async () => {
    api.GET.mockResolvedValue(apiOk(page([])));
    const store = useAlertsStore();

    await store.fetchAlerts('t1', { maxResults: 10, severity: 'warning', category: 'match', status: 'active' });

    expect(api.GET).toHaveBeenCalledWith('/tournaments/{tournamentId}/alerts', {
      params: {
        path: { tournamentId: 't1' },
        query: { limit: 10, severity: 'warning', category: 'match', status: 'active' },
      },
    });
  });

  it('acknowledges an alert with a status patch', async () => {
    api.GET.mockResolvedValue(apiOk(page([alertFrom('a1', { severity: 'info', category: 'court', title: 'T' })])));
    api.PATCH.mockResolvedValue(apiOk(alertFrom('a1', { severity: 'info', category: 'court', title: 'T' }, 'acknowledged')));
    const store = useAlertsStore();
    await store.fetchAlerts('t1');

    await store.acknowledgeAlert('t1', 'a1');

    expect(api.PATCH).toHaveBeenCalledWith('/tournaments/{tournamentId}/alerts/{alertId}', {
      params: { path: { tournamentId: 't1', alertId: 'a1' } },
      body: { status: 'acknowledged' },
    });
    expect(store.alerts[0].status).toBe('acknowledged');
  });
});
