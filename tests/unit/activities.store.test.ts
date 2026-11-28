import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { apiOk, page } from '../setup/mockApi';

const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), PUT: vi.fn(), PATCH: vi.fn(), DELETE: vi.fn() }));

vi.mock('@/services/api', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/services/api')>()), api }));

import { useActivityStore } from '@/stores/activities';

const activity = (id: string, type: string, message: string, createdAt: string) => ({
  id,
  tournamentId: 't1',
  type,
  message,
  createdAt,
});

describe('activities store', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    Object.values(api).forEach((fn) => fn.mockReset());
  });

  afterEach(() => {
    useActivityStore().unsubscribe();
    vi.useRealTimers();
  });

  it('categorizes fetched activities into match and court buckets', async () => {
    api.GET.mockResolvedValue(apiOk(page([
      activity('a1', 'match_started', 'Match started', '2026-02-27T10:00:00.000Z'),
      activity('a2', 'court_assigned', 'Court assigned', '2026-02-27T10:01:00.000Z'),
      activity('a3', 'announcement', 'Doors open', '2026-02-27T10:02:00.000Z'),
    ])));
    const store = useActivityStore();

    await store.fetchActivities('t1', 40);

    expect(api.GET).toHaveBeenCalledWith('/tournaments/{tournamentId}/activities', {
      params: { path: { tournamentId: 't1' }, query: { limit: 40 } },
    });
    expect(store.activities).toHaveLength(3);
    expect(store.activities[0].createdAt).toBeInstanceOf(Date);
    expect(store.matchActivities).toHaveLength(1);
    expect(store.courtActivities).toHaveLength(1);
    expect(store.recentActivities).toHaveLength(3);
  });

  it('refetches every 30 s while subscribed and stops on unsubscribe', async () => {
    vi.useFakeTimers();
    api.GET.mockResolvedValue(apiOk(page([])));
    const store = useActivityStore();

    store.subscribeActivities('t1');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(api.GET).toHaveBeenCalledTimes(2);

    store.unsubscribe();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(api.GET).toHaveBeenCalledTimes(2);
  });

  it('keeps an error message instead of throwing when the feed cannot load', async () => {
    api.GET.mockRejectedValue(new Error('offline'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = useActivityStore();

    await store.fetchActivities('t1');

    expect(store.error).toBe('Failed to load activities');
    expect(store.loading).toBe(false);
  });
});
