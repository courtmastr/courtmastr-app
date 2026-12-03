// Player store: my matches, self check-in, in-app alerts, push registration and alert preferences.
import { defineStore } from 'pinia';
import { RealtimeClient, tournamentChannel, type RealtimeEvent } from '@courtmastr/api-client';
import { computed, ref } from 'vue';
import { api, call, isApiError, type Schema } from '../services/api';
import {
  deleteMyDevice,
  deleteMyAccount,
  getMyNotificationPreferences,
  isSelfCheckInEnabled,
  listMyLeagueSessions,
  listMyMatches,
  myEntries,
  myRegistrations,
  putMyDevice,
  redeemPlayerCode,
  selfCheckIn,
  toMyMatch,
  updateMyNotificationPreferences,
  type AlertType,
  type DeletionBlocker,
  type MyEntry,
  type MyLeagueSession,
  type MyMatch,
  type NotificationPreferences,
  type PlayerLinkResult,
} from '../services/mobileEndpoints';
import { APNS_SANDBOX, CLIENT_VERSION, platform } from '../services/config';
import { groupByDay, liveTournaments, nextMatch } from '../logic/myMatches';
import { leagueSessionCards } from '../logic/league';
import { DEFAULT_PREFERENCES } from '../logic/alerts';
import { installId, store } from '../native/device';
import { enablePush, pushPermission } from '../native/push';

type Notification = Schema<'Notification'>;

const PUSH_ASKED_KEY = 'courtmastr.mobile.pushAsked';
/** Tournaments whose entries Today lists before a schedule exists (newest registrations first). */
const ENTRY_TOURNAMENT_LIMIT = 3;

/** Refetch my matches this long after a pushed change to one of them, and not more than once per second. */
const LIVE_REFETCH_DEBOUNCE_MS = 300;
const LIVE_REFETCH_MIN_GAP_MS = 1_000;
/** Ask the server to replay from a minute before the last event we saw, to cover clock skew. */
const SINCE_SLACK_MS = 60_000;

interface LiveConnection {
  readonly client: RealtimeClient;
  readonly unsubscribe: () => void;
}

export const usePlayerStore = defineStore('player', () => {
  const matches = ref<MyMatch[]>([]);
  /** The caller's entries (with names), so a player sees their entry before any match exists. */
  const entries = ref<MyEntry[]>([]);
  /** False until a load finishes; then true when the account has at least one linked entry. */
  const loaded = ref(false);
  /** League sessions of the caller (spec 05 5c): lineup, standby and late. Empty for a tournament-only player. */
  const leagueSessions = ref<MyLeagueSession[]>([]);
  const notifications = ref<Notification[]>([]);
  const preferences = ref<NotificationPreferences>({ push: DEFAULT_PREFERENCES.push, types: { ...DEFAULT_PREFERENCES.types } });
  const loading = ref(false);
  const loadError = ref<string | null>(null);
  const pushToken = ref<string | null>(null);

  const next = computed(() => nextMatch(matches.value));
  const upcomingGroups = computed(() => groupByDay(matches.value.filter((m) => m.status === 'scheduled' || m.status === 'ready' || m.status === 'in_progress')));
  const results = computed(() => matches.value.filter((m) => m.status === 'completed' || m.status === 'walkover'));
  const leagueCards = computed(() => leagueSessionCards(leagueSessions.value, matches.value));
  const unread = computed(() => notifications.value.filter((n) => !n.read).length);

  // --- Live scores (spec 01 section 7): a public live ticket per tournament with live scores, at most three. ---
  const live = new Map<string, LiveConnection>();
  /** Tournaments whose ticket was refused for good (live scores off); retried after the app comes back to the foreground. */
  const refused = new Set<string>();
  let foreground = true;
  let lastEventAt: string | null = null;
  let refetchTimer: ReturnType<typeof setTimeout> | null = null;
  let lastRefetchAt = 0;

  const scheduleRefetch = (): void => {
    if (refetchTimer) return;
    const wait = Math.max(LIVE_REFETCH_DEBOUNCE_MS, lastRefetchAt + LIVE_REFETCH_MIN_GAP_MS - Date.now());
    refetchTimer = setTimeout(() => {
      refetchTimer = null;
      lastRefetchAt = Date.now();
      void loadMatches();
    }, wait);
  };

  const onLiveEvents = (events: readonly RealtimeEvent[]): void => {
    const mine = new Set(matches.value.map((m) => m.matchId));
    let touched = false;
    for (const e of events) {
      if (e.type !== 'matchUpdated') continue;
      if (e.sentAt) lastEventAt = e.sentAt;
      if (mine.has(e.matchId)) touched = true;
    }
    if (touched) scheduleRefetch();
  };

  const connectLive = (tournamentId: string, slug: string): void => {
    let ticket: { value: string; wsUrl: string; expiresAtMs: number } | null = null;
    const ensureTicket = async (): Promise<string | null> => {
      if (!ticket || ticket.expiresAtMs - Date.now() < 60_000) {
        try {
          const issued = await call(api.POST('/public/tournaments/{slug}/live-tickets', { params: { path: { slug } } }));
          ticket = { value: issued.ticket, wsUrl: issued.wsUrl, expiresAtMs: Date.parse(issued.expiresAt) };
        } catch (err) {
          // No ticket: the screen keeps refreshing the way it always has. A final refusal stops asking.
          if (isApiError(err) && (err.code === 'LIVE_SCORES_NOT_ENABLED' || err.code === 'LIVE_TICKETS_DISABLED')) {
            refused.add(tournamentId);
            queueMicrotask(() => disconnectLive(tournamentId));
          } else {
            console.warn('Live ticket unavailable; retrying:', err);
          }
          return null;
        }
      }
      return ticket.value;
    };
    const client = new RealtimeClient({
      url: () => ticket?.wsUrl ?? '',
      getToken: ensureTicket,
      logger: { warn: (message, details) => console.warn(`[live] ${message}`, details) },
    });
    const unsubscribe = client.subscribe(tournamentChannel(tournamentId), {
      onEvents: onLiveEvents,
      onResync: scheduleRefetch,
      since: () => (lastEventAt ? new Date(Date.parse(lastEventAt) - SINCE_SLACK_MS).toISOString() : undefined),
    });
    live.set(tournamentId, { client, unsubscribe });
  };

  const disconnectLive = (tournamentId: string): void => {
    const conn = live.get(tournamentId);
    if (!conn) return;
    conn.unsubscribe();
    conn.client.close();
    live.delete(tournamentId);
  };

  /** Opens connections for the tournaments that need one and closes the rest. */
  const syncLive = (): void => {
    const wanted = foreground ? liveTournaments(matches.value) : new Map<string, string>();
    for (const id of [...live.keys()]) if (!wanted.has(id)) disconnectLive(id);
    for (const [id, slug] of wanted) if (!live.has(id) && !refused.has(id)) connectLive(id, slug);
  };

  /** App moved to the background (close every connection) or back to the foreground (reconnect and refetch). */
  const setForeground = async (active: boolean): Promise<void> => {
    foreground = active;
    if (!active) {
      syncLive();
      return;
    }
    refused.clear();
    await loadMatches();
  };

  const loadMatches = async (): Promise<void> => {
    loading.value = true;
    loadError.value = null;
    try {
      // Check-in state comes from the caller's registrations; a failure there only hides the check-in hint.
      const registrations = myRegistrations().catch((err: unknown) => {
        console.error('Error loading my registrations:', err);
        return null;
      });
      // League sessions only add the league card; a failure there hides the card and leaves the rest of Today.
      const sessions = listMyLeagueSessions().catch((err: unknown) => {
        console.error('Error loading my league sessions:', err);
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
      const regs = await registrations;
      const ids = regs ? new Set(regs.filter((r) => r.isCheckedIn || r.status === 'checked_in').map((r) => r.id)) : null;
      matches.value = all.map((item) => toMyMatch(item, ids ? ids.has(item.registrationId) : undefined));
      const leagues = await sessions;
      if (leagues) leagueSessions.value = leagues;
      if (regs) await loadEntries(regs.filter((r) => r.status !== 'withdrawn' && r.status !== 'rejected').map((r) => r.tournamentId));
      loaded.value = true;
      syncLive();
    } catch (err) {
      console.error('Error loading my matches:', err);
      loadError.value = isApiError(err) ? err.userMessage : 'Could not load your matches.';
    } finally {
      loading.value = false;
    }
  };

  /** Entry cards for Today: names come from GET /me/check-in for the few most recent tournaments. */
  const loadEntries = async (tournamentIds: string[]): Promise<void> => {
    const distinct = [...new Set(tournamentIds)].slice(0, ENTRY_TOURNAMENT_LIMIT);
    const lists = await Promise.all(
      distinct.map((id) =>
        myEntries(id).catch((err: unknown) => {
          console.error('Error loading my entries:', err);
          return [] as MyEntry[];
        }),
      ),
    );
    entries.value = lists.flat();
  };

  /** Links an organizer-entered player with the code from the desk, then reloads Today. */
  const linkWithCode = async (code: string): Promise<PlayerLinkResult> => {
    const result = await redeemPlayerCode(code);
    await loadMatches();
    return result;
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

  /** Marks every alert read: the list updates at once, the server call follows (bounded to the newest 50 there). */
  const markAllRead = async (): Promise<void> => {
    if (!notifications.value.some((n) => !n.read)) return;
    notifications.value = notifications.value.map((n) => (n.read ? n : { ...n, read: true }));
    try {
      await call(api.POST('/me/notifications/read-all'));
    } catch (err) {
      console.error('Error marking all notifications read:', err);
    }
  };

  /** "I am here": checks in the caller's own linked player(s), with the venue QR code when one was scanned. */
  const checkIn = async (match: MyMatch, venueCode?: string): Promise<void> => {
    const result = await selfCheckIn(match.tournamentId, match.registrationId, venueCode);
    matches.value = matches.value.map((m) => (m.registrationId === match.registrationId ? { ...m, checkedIn: result.checkedIn } : m));
  };

  /**
   * Whether "I am here" works without the venue QR in this tournament. Null when it could not be read: the screen
   * then keeps the button and the server still refuses with VENUE_CODE_REQUIRED when self check-in is off.
   */
  const selfCheckInEnabled = async (tournamentId: string): Promise<boolean | null> => {
    try {
      return await isSelfCheckInEnabled(tournamentId);
    } catch (err) {
      console.error('Error loading the self check-in setting:', err);
      return null;
    }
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
    entries.value = [];
    leagueSessions.value = [];
    loaded.value = false;
    notifications.value = [];
  };

  /**
   * Deletes the account. On success the local player state is cleared (the server already dropped this device).
   * A last owner or admin gets the roles to hand over; nothing is deleted then.
   */
  const deleteAccount = async (): Promise<{ deleted: true } | { deleted: false; blockers: DeletionBlocker[]; message: string }> => {
    try {
      await deleteMyAccount();
    } catch (err) {
      console.error('Error deleting the account:', err);
      const raw = isApiError(err) && err.code === 'ACCOUNT_HOLDS_LAST_ROLE' ? (err.problem as { blockers?: unknown } | undefined)?.blockers : undefined;
      return { deleted: false, blockers: Array.isArray(raw) ? (raw as DeletionBlocker[]) : [], message: isApiError(err) ? err.userMessage : 'Your account could not be deleted. Try again.' };
    }
    matches.value = [];
    entries.value = [];
    leagueSessions.value = [];
    loaded.value = false;
    notifications.value = [];
    return { deleted: true };
  };

  return {
    matches,
    entries,
    leagueSessions,
    leagueCards,
    loaded,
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
    setForeground,
    linkWithCode,
    findMatch,
    selfCheckInEnabled,
    loadNotifications,
    markRead,
    markAllRead,
    checkIn,
    loadPreferences,
    setPreference,
    setPush,
    enableAlerts,
    shouldOfferAlerts,
    resumeAlerts,
    unregisterDevice,
    deleteAccount,
  };
});
