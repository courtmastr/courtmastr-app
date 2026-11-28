// Notifications Store - in-app notifications (GET /me/notifications) and the local toast queue (CP-005).
// Notifications are fetched, not streamed (ADR-001 4.5): a refetch on window focus and every minute while subscribed.
import { defineStore } from 'pinia';
import { ref, computed } from 'vue';
import { api, call, toDate, type Schema } from '@/services/api';
import type { Notification } from '@/types';
import { logger } from '@/utils/logger';

const REFRESH_MS = 60_000;

const mapNotification = (n: Schema<'Notification'>): Notification => ({
  id: n.id,
  userId: n.userId,
  type: n.type,
  title: n.title,
  message: n.message,
  data: n.data,
  read: n.read,
  createdAt: toDate(n.createdAt) ?? new Date(),
});

export const useNotificationStore = defineStore('notifications', () => {
  // State
  const notifications = ref<Notification[]>([]);
  const loading = ref(false);
  const error = ref<string | null>(null);

  // Local notifications (for toast messages)
  const toastNotifications = ref<Array<{
    id: string;
    type: 'success' | 'error' | 'warning' | 'info';
    message: string;
    timeout?: number;
  }>>([]);

  let refreshTimer: ReturnType<typeof setInterval> | null = null;
  let focusListener: (() => void) | null = null;

  // Getters
  const unreadNotifications = computed(() =>
    notifications.value.filter((n) => !n.read)
  );

  const unreadCount = computed(() => unreadNotifications.value.length);

  const recentNotifications = computed(() =>
    notifications.value.slice(0, 10)
  );

  // Fetch notifications for the signed-in user (the API scopes them to the caller).
  async function fetchNotifications(_userId?: string, announceNew = false): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
      const page = await call(api.GET('/me/notifications', { params: { query: { limit: 50 } } }), { toast: false });
      const next = page.items.map(mapNotification);
      if (announceNew) {
        const known = new Set(notifications.value.map((n) => n.id));
        next.filter((n) => !n.read && !known.has(n.id)).forEach((n) => showToast('info', n.message));
      }
      notifications.value = next;
    } catch (err) {
      logger.error('Error fetching notifications:', err);
      error.value = 'Failed to load notifications';
    } finally {
      loading.value = false;
    }
  }

  // Keep notifications fresh: an initial fetch, then a refetch on focus and every minute.
  function subscribeNotifications(userId: string): void {
    unsubscribe();
    void fetchNotifications(userId);
    refreshTimer = setInterval(() => void fetchNotifications(userId, true), REFRESH_MS);
    if (typeof window !== 'undefined') {
      focusListener = () => void fetchNotifications(userId, true);
      window.addEventListener('focus', focusListener);
    }
  }

  // Mark notification as read
  async function markAsRead(notificationId: string): Promise<void> {
    try {
      await call(api.POST('/me/notifications/{notificationId}/read', { params: { path: { notificationId } } }), { toast: 'Failed to mark notification read' });
      const notification = notifications.value.find((n) => n.id === notificationId);
      if (notification) notification.read = true;
    } catch (err) {
      logger.error('Error marking notification as read:', err);
      throw err;
    }
  }

  // Mark all notifications as read
  async function markAllAsRead(_userId?: string): Promise<void> {
    try {
      await call(api.POST('/me/notifications/read-all'), { toast: 'Failed to mark notifications read' });
      notifications.value.forEach((n) => {
        n.read = true;
      });
    } catch (err) {
      logger.error('Error marking all notifications as read:', err);
      throw err;
    }
  }

  // Delete notification
  async function deleteNotification(notificationId: string): Promise<void> {
    try {
      await call(api.DELETE('/me/notifications/{notificationId}', { params: { path: { notificationId } } }), { toast: 'Failed to delete notification' });
      notifications.value = notifications.value.filter((n) => n.id !== notificationId);
    } catch (err) {
      logger.error('Error deleting notification:', err);
      throw err;
    }
  }

  // Delete all of the caller's notifications
  async function clearAllNotifications(_userId?: string): Promise<void> {
    try {
      await Promise.all(notifications.value.map((n) => deleteNotification(n.id)));
    } catch (err) {
      logger.error('Error clearing notifications:', err);
      throw err;
    }
  }

  // Show toast notification (local only)
  function showToast(
    type: 'success' | 'error' | 'warning' | 'info',
    message: string,
    timeout: number = 5000
  ): void {
    const id = Date.now().toString();
    toastNotifications.value.push({ id, type, message, timeout });

    // Auto-remove after timeout
    if (timeout > 0) {
      setTimeout(() => {
        removeToast(id);
      }, timeout);
    }
  }

  // Remove toast notification
  function removeToast(id: string): void {
    toastNotifications.value = toastNotifications.value.filter((t) => t.id !== id);
  }

  // Cleanup subscription
  function unsubscribe(): void {
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
    if (focusListener && typeof window !== 'undefined') window.removeEventListener('focus', focusListener);
    focusListener = null;
  }

  return {
    // State
    notifications,
    toastNotifications,
    loading,
    error,
    // Getters
    unreadNotifications,
    unreadCount,
    recentNotifications,
    // Actions
    fetchNotifications,
    subscribeNotifications,
    markAsRead,
    markAllAsRead,
    deleteNotification,
    clearAllNotifications,
    showToast,
    removeToast,
    unsubscribe,
  };
});
