// Player store: my matches, self check-in, in-app alerts, push registration and alert preferences.
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { api, call, isApiError, type Schema } from '../services/api';
import {
  deleteMyDevice,
  getMyNotificationPreferences,
  listMyMatches,
  putMyDevice,
  selfCheckIn,
  updateMyNotificationPreferences,
  type AlertType,
  type MyMatch,
  type NotificationPreferences,
} from '../services/mobileEndpoints';
import { CLIENT_VERSION, platform } from '../services/config';
import { groupByDay, nextMatch } from '../logic/myMatches';
import { DEFAULT_PREFERENCES } from '../logic/alerts';
import { installId, store } from '../native/device';
import { enablePush, pushPermission } from '../native/push';

type Notification = Schema<'Notification'>;

const PUSH_ASKED_KEY = 'courtmastr.mobile.pushAsked';

export const usePlayerStore = defineStore('player', () => {
  const matches = ref<MyMatch[]>([]);
  const notifications = ref<Notification[]>([]);
  const preferences = ref<NotificationPreferences>({ ...DEFAULT_PREFERENCES });
  const loading = ref(false);
  const loadError = ref<string | null>(null);
  /** The server does not have GET /me/matches yet (spec change in progress): show a plain notice, not an error. */
  const matchesUnavailable = ref(false);
  const pushToken = ref<string | null>(null);

  const next = computed(() => nextMatch(matches.value));
  const upcomingGroups = computed(() => groupByDay(matches.value.filter((m) => m.status === 'scheduled' || m.status === 'ready' || m.status === 'in_progress')));
  const results = computed(() => matches.value.filter((m) => m.status === 'completed' || m.status === 'walkover'));
  const unread = computed(() => notifications.value.filter((n) => !n.read).length);

  const loadMatches = async (): Promise<void> => {
    loading.value = true;
    loadError.value = null;
    try {
      const all: MyMatch[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 10; page++) {
        const result = await listMyMatches('all', cursor);
        all.push(...result.items);
        if (!result.nextCursor) break;
        cursor = result.nextCursor;
      }
      matches.value = all;
      matchesUnavailable.value = false;
    } catch (err) {
      if (isApiError(err) && (err.status === 404 || err.status === 501)) {
        matchesUnavailable.value = true;
        matches.value = [];
        return;
      }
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

  /** "I am here": checks in the player (and the partner when both are present) with the venue's QR token. */
  const checkIn = async (match: MyMatch, venueToken: string, withPartner: boolean): Promise<void> => {
    const result = await selfCheckIn(match.tournamentId, match.registrationId, venueToken, withPartner ? ['player', 'partner'] : ['player']);
    matches.value = matches.value.map((m) =>
      m.registrationId === match.registrationId ? { ...m, checkedIn: result.checkedIn, checkInOpen: !result.checkedIn, partnerCheckedIn: withPartner ? true : m.partnerCheckedIn } : m,
    );
  };

  const loadPreferences = async (): Promise<void> => {
    try {
      preferences.value = { ...DEFAULT_PREFERENCES, ...(await getMyNotificationPreferences()) };
    } catch (err) {
      if (!(isApiError(err) && err.status === 404)) console.error('Error loading alert preferences:', err);
    }
  };

  const setPreference = async (type: AlertType, on: boolean): Promise<void> => {
    const previous = preferences.value[type];
    preferences.value = { ...preferences.value, [type]: on };
    try {
      preferences.value = { ...DEFAULT_PREFERENCES, ...(await updateMyNotificationPreferences({ [type]: on })) };
    } catch (err) {
      preferences.value = { ...preferences.value, [type]: previous };
      console.error('Error saving an alert preference:', err);
      throw err;
    }
  };

  const registerDevice = async (token: string): Promise<void> => {
    pushToken.value = token;
    const p = platform();
    if (p === 'web') return;
    try {
      await putMyDevice(await installId(), { platform: p, pushToken: token, appVersion: CLIENT_VERSION, locale: navigator.language });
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
    matchesUnavailable,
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
    enableAlerts,
    shouldOfferAlerts,
    resumeAlerts,
    unregisterDevice,
  };
});
