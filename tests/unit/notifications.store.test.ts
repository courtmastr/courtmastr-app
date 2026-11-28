import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { apiOk, page } from '../setup/mockApi';

const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), PUT: vi.fn(), PATCH: vi.fn(), DELETE: vi.fn() }));

vi.mock('@/services/api', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/services/api')>()), api }));

import { useNotificationStore } from '@/stores/notifications';

const notification = (id: string, read: boolean, message: string) => ({
  id,
  userId: 'user-1',
  type: 'match_ready',
  title: 'Match ready',
  message,
  read,
  createdAt: '2026-02-27T10:00:00.000Z',
});

describe('notifications store', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    Object.values(api).forEach((fn) => fn.mockReset());
  });

  afterEach(() => {
    useNotificationStore().unsubscribe();
    vi.useRealTimers();
  });

  it('toasts unread notifications that arrive on a refetch, not the ones loaded first', async () => {
    vi.useFakeTimers();
    api.GET
      .mockResolvedValueOnce(apiOk(page([notification('n1', false, 'Court 1 ready')])))
      .mockResolvedValue(apiOk(page([notification('n2', false, 'Court 2 ready'), notification('n1', false, 'Court 1 ready')])));
    const store = useNotificationStore();

    store.subscribeNotifications('user-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(store.notifications).toHaveLength(1);
    expect(store.toastNotifications).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(60_000);

    expect(api.GET).toHaveBeenCalledWith('/me/notifications', { params: { query: { limit: 50 } } });
    expect(store.notifications).toHaveLength(2);
    expect(store.unreadCount).toBe(2);
    expect(store.toastNotifications).toHaveLength(1);
    expect(store.toastNotifications[0]).toEqual(expect.objectContaining({ type: 'info', message: 'Court 2 ready' }));
  });

  it('keeps an error message when notifications cannot load', async () => {
    api.GET.mockRejectedValue(new Error('network down'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = useNotificationStore();

    await store.fetchNotifications();

    expect(store.error).toBe('Failed to load notifications');
  });

  it('marks one or all notifications read through the API', async () => {
    api.GET.mockResolvedValue(apiOk(page([notification('n1', false, 'a'), notification('n2', false, 'b')])));
    api.POST.mockResolvedValue(apiOk(undefined, 204));
    const store = useNotificationStore();
    await store.fetchNotifications();

    await store.markAsRead('n1');
    expect(api.POST).toHaveBeenCalledWith('/me/notifications/{notificationId}/read', { params: { path: { notificationId: 'n1' } } });
    expect(store.unreadCount).toBe(1);

    await store.markAllAsRead();
    expect(api.POST).toHaveBeenCalledWith('/me/notifications/read-all');
    expect(store.unreadCount).toBe(0);
  });
});
