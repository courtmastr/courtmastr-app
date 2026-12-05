// Session store: who is using the app and in which modes. How a person enters picks the mode; nobody picks a role
// from a menu.
//   Player:  signed in (Cognito, or the local dev issuer). Sees Today, Matches and Me.
//   Scorer:  a volunteer PIN session for a tournament, or a signed-in user with a scorekeeper/organizer membership.
//   Guest:   neither. Can watch a tournament by its QR code or link.
// A person can hold several modes: a signed-in player who is also a scorekeeper gets the Score tab too.
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import type { AuthSession } from '@web-auth/AuthProvider';
import { getAuthProvider } from '@web-auth/index';
import { api, bearer, call, setAccessTokenProvider, type Schema } from '../services/api';
import { store } from '../native/device';

type Me = Schema<'Me'>;
type ScoringConfig = Schema<'ScoringConfig'>;

export interface PinSession {
  readonly tournamentId: string;
  readonly sessionToken: string;
  readonly expiresAtMs: number;
  readonly refreshableUntilMs?: number;
  readonly tournamentName?: string;
  readonly slug?: string;
  readonly scoring?: ScoringConfig;
}

export interface ScorerTournament {
  readonly tournamentId: string;
  readonly name: string;
  readonly via: 'pin' | 'membership';
}

const PIN_KEY = 'courtmastr.mobile.pinSessions';
/** Refresh a PIN session this long before it expires. */
const REFRESH_MARGIN_MS = 10 * 60_000;

export const useSessionStore = defineStore('session', () => {
  const user = ref<AuthSession | null>(null);
  const me = ref<Me | null>(null);
  const pinSessions = ref<Record<string, PinSession>>({});
  const ready = ref(false);

  const signedIn = computed(() => user.value !== null);
  const displayName = computed(() => me.value?.user.displayName || user.value?.displayName || user.value?.email || '');

  const liveSessions = computed(() => Object.values(pinSessions.value).filter((s) => s.expiresAtMs > Date.now() || (s.refreshableUntilMs ?? 0) > Date.now()));

  const scorerTournaments = computed<ScorerTournament[]>(() => {
    const list = new Map<string, ScorerTournament>();
    for (const s of liveSessions.value) list.set(s.tournamentId, { tournamentId: s.tournamentId, name: s.tournamentName ?? 'Tournament', via: 'pin' });
    for (const t of me.value?.tournaments ?? []) {
      if ((t.role === 'scorekeeper' || t.role === 'organizer') && !list.has(t.tournamentId)) {
        list.set(t.tournamentId, { tournamentId: t.tournamentId, name: t.name ?? 'Tournament', via: 'membership' });
      }
    }
    return [...list.values()];
  });

  const isScorer = computed(() => scorerTournaments.value.length > 0);
  const isPlayer = computed(() => signedIn.value);
  const isGuest = computed(() => !isScorer.value && !isPlayer.value);

  const persistPins = async (): Promise<void> => {
    await store.set(PIN_KEY, pinSessions.value);
  };

  const loadMe = async (): Promise<void> => {
    try {
      me.value = await call(api.GET('/me'));
    } catch (err) {
      // A first sign-in has no profile yet: create it from the provider's name.
      if (err && typeof err === 'object' && 'status' in err && (err as { status: number }).status === 404 && user.value) {
        me.value = await call(api.POST('/me', { body: { displayName: user.value.displayName || user.value.email.split('@')[0] } }));
        return;
      }
      console.error('Error loading /me:', err);
      throw err;
    }
  };

  /** Restores the signed-in user and the PIN sessions kept on the device. */
  const init = async (): Promise<void> => {
    if (ready.value) return;
    try {
      const provider = await getAuthProvider();
      setAccessTokenProvider(() => provider.getAccessToken());
      pinSessions.value = (await store.get<Record<string, PinSession>>(PIN_KEY)) ?? {};
      user.value = await provider.restore();
      if (user.value) await loadMe().catch(() => undefined);
    } catch (err) {
      console.error('Error restoring the session:', err);
    } finally {
      ready.value = true;
    }
  };

  const signIn = async (email: string, password: string): Promise<void> => {
    const provider = await getAuthProvider();
    user.value = await provider.signInWithPassword(email, password);
    await loadMe();
  };

  const signOut = async (): Promise<void> => {
    const provider = await getAuthProvider();
    await provider.signOut();
    user.value = null;
    me.value = null;
  };

  const devPersonas = async (): Promise<readonly { email: string; label: string }[]> => (await getAuthProvider()).personas;

  /**
   * Exchanges a scorekeeper PIN for a tournament session (POST /public/volunteer-sessions). `tournament` may be the ID,
   * the 6-character join code or the slug; the session is kept under the ID the server resolved. `linkCode` is the
   * scanned court QR code, when the scorekeeper came from one.
   */
  const enterPin = async (tournament: string, pin: string, linkCode?: string): Promise<PinSession> => {
    const issued = await call(
      api.POST('/public/volunteer-sessions', { body: { tournamentId: tournament, role: 'scorekeeper', pin, mode: 'staff', deviceLabel: 'CourtMastr app', ...(linkCode ? { linkCode } : {}) } }),
    );
    const tournamentId = issued.tournamentId;
    const info = await call(api.GET('/volunteer-sessions/current', { headers: bearer(issued.sessionToken) })).catch(() => null);
    const session: PinSession = {
      tournamentId,
      sessionToken: issued.sessionToken,
      expiresAtMs: issued.expiresAtMs,
      refreshableUntilMs: issued.refreshableUntilMs,
      tournamentName: info?.tournamentName,
      slug: info?.slug,
      scoring: info?.scoring,
    };
    pinSessions.value = { ...pinSessions.value, [tournamentId]: session };
    await persistPins();
    return session;
  };

  const forgetPin = async (tournamentId: string): Promise<void> => {
    const held = pinSessions.value[tournamentId];
    const next = { ...pinSessions.value };
    delete next[tournamentId];
    pinSessions.value = next;
    await persistPins();
    if (held) await call(api.DELETE('/volunteer-sessions/current', { headers: bearer(held.sessionToken) })).catch(() => undefined);
  };

  /**
   * Credential headers for a tournament call: the PIN session token when this device holds one (refreshed when
   * close to expiry), otherwise none, so the client sends the signed-in user's JWT. Null when the PIN session
   * lapsed and cannot be refreshed: the scorer must enter the PIN again.
   */
  const headersFor = async (tournamentId: string): Promise<Record<string, string> | null> => {
    const held = pinSessions.value[tournamentId];
    if (!held) return signedIn.value ? {} : null;
    const now = Date.now();
    if (held.expiresAtMs - now > REFRESH_MARGIN_MS) return bearer(held.sessionToken);
    if ((held.refreshableUntilMs ?? 0) <= now && held.expiresAtMs <= now) return null;
    try {
      const refreshed = await call(api.POST('/volunteer-sessions/current/refresh', { headers: bearer(held.sessionToken) }));
      const next: PinSession = { ...held, sessionToken: refreshed.sessionToken, expiresAtMs: refreshed.expiresAtMs, refreshableUntilMs: refreshed.refreshableUntilMs };
      pinSessions.value = { ...pinSessions.value, [tournamentId]: next };
      await persistPins();
      return bearer(next.sessionToken);
    } catch (err) {
      console.error('Error refreshing the scorer session:', err);
      return held.expiresAtMs > now ? bearer(held.sessionToken) : null;
    }
  };

  /** The session token of a PIN tournament, for the realtime socket. */
  const pinTokenFor = (tournamentId: string): string | null => pinSessions.value[tournamentId]?.sessionToken ?? null;

  const scoringFor = (tournamentId: string): ScoringConfig | undefined => pinSessions.value[tournamentId]?.scoring;

  return {
    user,
    me,
    pinSessions,
    ready,
    signedIn,
    displayName,
    scorerTournaments,
    isScorer,
    isPlayer,
    isGuest,
    init,
    signIn,
    signOut,
    devPersonas,
    enterPin,
    forgetPin,
    headersFor,
    pinTokenFor,
    scoringFor,
    loadMe,
  };
});
