// Player store: my matches, self check-in, in-app alerts, push registration and alert preferences.
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { api, call, isApiError, type Schema } from '../services/api';
import {
  checkedInRegistrations,
  deleteMyDevice,
  getMyNotificationPreferences,
  listMyMatches,
  putMyDevice,
  selfCheckIn,
  toMyMatch,
  updateMyNotificationPreferences,
  type AlertType,
  type MyMatch,
  type NotificationPreferences,
} from '../services/mobileEndpoints';
import { APNS_SANDBOX, CLIENT_VERSION, platform } from '../services/config';
import { groupByDay, nextMatch } from '../logic/myMatches';
import { DEFAULT_PREFERENCES } from '../logic/alerts';
import { installId, store } from '../native/device';
import { enablePush, pushPermission } from '../native/push';

type Notification = Schema<'Notification'>;

const PUSH_ASKED_KEY = 'courtmastr.mobile.pushAsked';

export const usePlayerStore = defineStore('player', () => {
  const matches = ref<MyMatch[]>([]);
  const notifications = ref<Notification[]>([]);
  const preferences = ref<NotificationPreferences>({ push: DEFAULT_PREFERENCES.push, types: { ...DEFAULT_PREFERENCES.types } });
  const loading = ref(false);
  const loadError = ref<string | null>(null);
  const pushToken = ref<string | null>(null);

  const next = computed(() => nextMatch(matches.value));
  const upcomingGroups = computed(() => groupByDay(matches.value.filter((m) => m.status === 'scheduled' || m.status === 'ready' || m.status === 'in_progress')));
  const results = computed(() => matches.value.filter((m) => m.status === 'completed' || m.status === 'walkover'));
  const unread = computed(() => notifications.value.filter((n) => !n.read).length);

  const loadMatches = async (): Promise<void> => {
    loading.value = true;
    loadError.value = null;
    try {
      // Check-in state comes from the caller's registrations; a failure there only hides the check-in hint.
      const checkedIn = checkedInRegistrations().catch((err: unknown) => {
        console.error('Error loading my registrations:', err);
        return null;
      });
      const all: Parameters<typeof toMyMatch>[0][] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 10; page++) {
        const result = await listMyMatches('all', cursor);
        all.push(...result.items);
        if (!result.nextCursor) break;
        cursor = result.nextCursor;
      }
      const ids = await checkedIn;
      matches.value = all.map((item) => toMyMatch(item, ids ? ids.has(item.registrationId) : undefined));
    } catch (err) {
      console.error('Error loading my matches:', err);
      loadError.value = isApiError(err) ? err.userMessage : 'Could not load your matches.';
    } finally {
      loading.value = false;
    }
  };

  const findMatch = (tournamentId: string, matchId: string): MyMatch | undefined =>
    matches.value.find((m) => m.tournamentId === tournamentId && m.matchId === matchId);

  const loadNotifications = async (): Promise<void> => {
    try {
      const page = await call(api.GET('/me/notifications', { params: { query: { limit: 50 } } }));
      notifications.value = page.items;
    } catch (err) {
      console.error('Error loading notifications:', err);
    }
  };

  const markRead = async (id: string): Promise<void> => {
    notifications.value = notifications.value.map((n) => (n.id === id ? { ...n, read: true } : n));
    try {
      await call(api.POST('/me/notifications/{notificationId}/read', { params: { path: { notificationId: id } } }));
    } catch (err) {
      console.error('Error marking a notification read:', err);
    }
  };

  /** "I am here": checks in the caller's own linked player(s) on the registration with the venue QR code. */
  const checkIn = async (match: MyMatch, venueCode: string): Promise<void> => {
    const result = await selfCheckIn(match.tournamentId, match.registrationId, venueCode);
    matches.value = matches.value.map((m) => (m.registrationId === match.registrationId ? { ...m, checkedIn: result.checkedIn } : m));
  };

  const loadPreferences = async (): Promise<void> => {
    try {
      preferences.value = await getMyNotificationPreferences();
    } catch (err) {
      console.error('Error loading alert preferences:', err);
    }
  };

  const savePreferences = async (patch: { push?: boolean; types?: Partial<Record<AlertType, boolean>> }): Promise<void> => {
    const previous = preferences.value;
    preferences.value = { push: patch.push ?? previous.push, types: { ...previous.types, ...patch.types } };
    try {
      preferences.value = await updateMyNotificationPreferences(patch);
    } catch (err) {
      preferences.value = previous;
      console.error('Error saving alert preferences:', err);
      throw err;
    }
  };

  const setPreference = (type: AlertType, on: boolean): Promise<void> => savePreferences({ types: { [type]: on } });

  const setPush = (on: boolean): Promise<void> => savePreferences({ push: on });

  const registerDevice = async (token: string): Promise<void> => {
    pushToken.value = token;
    const p = platform();
    if (p === 'web') return;
    try {
      await putMyDevice(await installId(), { platform: p, pushToken: token, apnsSandbox: p === 'ios' && APNS_SANDBOX, appVersion: CLIENT_VERSION, locale: navigator.language });
    } catch (err) {
      console.error('Error registering this device for alerts:', err);
    }
  };

  /**
   * Asks for push permission once, after the player has a registration, with a reason shown first by the caller.
   * Returns false when the person declined or the device cannot receive push.
   */
  const enableAlerts = async (onOpen: (data: Record<string, unknown> | undefined) => void): Promise<boolean> => {
    await store.set(PUSH_ASKED_KEY, true);
    return enablePush({ onToken: (t) => void registerDevice(t), onOpen });
  };

  /** True when the app should offer alerts now: the player has a match and was never asked. */
  const shouldOfferAlerts = async (): Promise<boolean> => {
    if (matches.value.length === 0) return false;
    if (await store.get<boolean>(PUSH_ASKED_KEY)) return false;
    return (await pushPermission()) === 'prompt';
  };

  /** Re-registers silently on launch when permission was already granted. */
  const resumeAlerts = async (onOpen: (data: Record<string, unknown> | undefined) => void): Promise<void> => {
    if ((await pushPermission()) === 'granted') await enablePush({ onToken: (t) => void registerDevice(t), onOpen });
  };

  /** On sign-out: stop pushes to this device. */
  const unregisterDevice = async (): Promise<void> => {
    try {
      await deleteMyDevice(await installId());
    } catch (err) {
      if (!(isApiError(err) && err.status === 404)) console.error('Error removing this device from alerts:', err);
    }
    matches.value = [];
    notifications.value = [];
  };

  return {
    matches,
    notifications,
    preferences,
    loading,
    loadError,
    pushToken,
    next,
    upcomingGroups,
    results,
    unread,
    loadMatches,
    findMatch,
    loadNotifications,
    markRead,
    checkIn,
    loadPreferences,
    setPreference,
    setPush,
    enableAlerts,
    shouldOfferAlerts,
    resumeAlerts,
    unregisterDevice,
  };
});
