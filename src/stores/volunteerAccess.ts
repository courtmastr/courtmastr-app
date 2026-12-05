// Volunteer Access Store — PIN exchange for volunteer sessions (POST /public/volunteer-sessions, ADR-001 E5).
// The session token is a short-lived bearer scoped to one tournament and role. It lives in sessionStorage (this
// browser tab only), never in localStorage, and is sent per request with volunteerAuth().
import { computed, ref } from 'vue';
import { defineStore } from 'pinia';
import { api, call, volunteerAuth } from '@/services/api';
import type { ScoringConfig, VolunteerRole, VolunteerSession } from '@/types';
import { logger } from '@/utils/logger';

const STORAGE_KEY = 'courtmastr.volunteer.session';

export type VolunteerSessionMode = 'staff' | 'kiosk';

interface IssueVolunteerSessionInput {
  tournamentId: string;
  role: VolunteerRole;
  pin: string;
  /** `kiosk` sessions only reach the /kiosk/* self check-in routes (unattended devices). */
  mode?: VolunteerSessionMode;
  deviceLabel?: string;
  /** The scanned court QR code, when the volunteer came from one: it lets a scorekeeper in through a PIN lock. */
  linkCode?: string;
}

export interface ActiveVolunteerSession extends VolunteerSession {
  mode: VolunteerSessionMode;
  tournamentName?: string;
  slug?: string;
  /** The tournament's default scoring, from the session description (a volunteer cannot read the tournament). */
  scoring?: ScoringConfig;
}

const normalizeScoring = (value: unknown): ScoringConfig | undefined => {
  if (!value || typeof value !== 'object') return undefined;
  const candidate = value as Partial<ScoringConfig>;
  if (!Number.isInteger(candidate.gamesPerMatch) || !Number.isInteger(candidate.pointsToWin) || !Number.isInteger(candidate.mustWinBy)) {
    return undefined;
  }
  return {
    gamesPerMatch: Number(candidate.gamesPerMatch),
    pointsToWin: Number(candidate.pointsToWin),
    mustWinBy: Number(candidate.mustWinBy),
    maxPoints: Number.isInteger(candidate.maxPoints) ? Number(candidate.maxPoints) : null,
  };
};

const getStorage = (): Storage | null => {
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
};

const isVolunteerRole = (value: unknown): value is VolunteerRole =>
  value === 'checkin' || value === 'scorekeeper';

const normalizeSession = (value: unknown): ActiveVolunteerSession | null => {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Partial<ActiveVolunteerSession>;
  if (
    typeof candidate.tournamentId !== 'string' ||
    !isVolunteerRole(candidate.role) ||
    typeof candidate.sessionToken !== 'string' ||
    !Number.isInteger(candidate.pinRevision) ||
    !Number.isFinite(candidate.expiresAtMs)
  ) {
    return null;
  }
  return {
    tournamentId: candidate.tournamentId,
    role: candidate.role,
    sessionToken: candidate.sessionToken,
    pinRevision: Number(candidate.pinRevision),
    expiresAtMs: Number(candidate.expiresAtMs),
    mode: candidate.mode === 'kiosk' ? 'kiosk' : 'staff',
    tournamentName: typeof candidate.tournamentName === 'string' ? candidate.tournamentName : undefined,
    slug: typeof candidate.slug === 'string' ? candidate.slug : undefined,
    scoring: normalizeScoring(candidate.scoring),
  };
};

const readStoredSession = (): ActiveVolunteerSession | null => {
  const storage = getStorage();
  const raw = storage?.getItem(STORAGE_KEY);
  if (!raw) return null;
  try {
    const parsed = normalizeSession(JSON.parse(raw));
    if (!parsed || parsed.expiresAtMs <= Date.now()) {
      storage?.removeItem(STORAGE_KEY);
      return null;
    }
    return parsed;
  } catch (error) {
    logger.error('Error parsing stored volunteer session:', error);
    storage?.removeItem(STORAGE_KEY);
    return null;
  }
};

const persistSession = (session: ActiveVolunteerSession | null): void => {
  const storage = getStorage();
  if (!storage) return;
  if (!session) storage.removeItem(STORAGE_KEY);
  else storage.setItem(STORAGE_KEY, JSON.stringify(session));
};

export const useVolunteerAccessStore = defineStore('volunteerAccess', () => {
  const session = ref<ActiveVolunteerSession | null>(readStoredSession());
  // True once a volunteer session has been established on this device in this page lifetime.
  // Stays true even after expiry so the scoring store can distinguish "scorer with expired
  // session" from "admin who never had one".
  const isVolunteerDevice = ref(session.value !== null);

  const clearSession = (): void => {
    const previous = session.value;
    session.value = null;
    persistSession(null);
    if (previous && previous.expiresAtMs > Date.now()) {
      void call(api.DELETE('/volunteer-sessions/current', { headers: volunteerAuth(previous.sessionToken) }), { toast: false })
        .catch((error: unknown) => logger.warn('Volunteer sign-out failed', error));
    }
  };

  const getActiveSession = (): ActiveVolunteerSession | null => {
    if (!session.value) return null;
    if (session.value.expiresAtMs <= Date.now()) {
      session.value = null;
      persistSession(null);
      return null;
    }
    return session.value;
  };

  const currentSession = computed(() => getActiveSession());

  const setSession = (nextSession: VolunteerSession & Partial<ActiveVolunteerSession>): void => {
    const normalized = normalizeSession(nextSession);
    if (!normalized) throw new Error('Volunteer session is invalid');
    session.value = normalized;
    isVolunteerDevice.value = true;
    persistSession(normalized);
  };

  const hasValidSession = (tournamentId: string, role: VolunteerRole): boolean => {
    const activeSession = getActiveSession();
    return Boolean(activeSession && activeSession.tournamentId === tournamentId && activeSession.role === role);
  };

  /** The token for API calls made in volunteer mode for this tournament, if any. */
  const tokenFor = (tournamentId: string, role?: VolunteerRole): string | null => {
    const activeSession = getActiveSession();
    if (!activeSession || activeSession.tournamentId !== tournamentId) return null;
    if (role && activeSession.role !== role) return null;
    return activeSession.sessionToken;
  };

  const requestSession = async (input: IssueVolunteerSessionInput): Promise<ActiveVolunteerSession> => {
    const issued = await call(
      api.POST('/public/volunteer-sessions', {
        body: {
          tournamentId: input.tournamentId,
          role: input.role,
          pin: input.pin,
          mode: input.mode ?? 'staff',
          deviceLabel: input.deviceLabel,
          ...(input.linkCode ? { linkCode: input.linkCode } : {}),
        },
      }),
      { toast: false },
    );
    const nextSession = normalizeSession(issued);
    if (!nextSession) throw new Error('Volunteer session response was invalid');

    // The session description carries the tournament name for the volunteer header.
    const info = await call(api.GET('/volunteer-sessions/current', { headers: volunteerAuth(nextSession.sessionToken) }), {
      toast: false,
    }).catch((error: unknown) => {
      logger.warn('Could not describe the volunteer session', error);
      return null;
    });
    const described: ActiveVolunteerSession = {
      ...nextSession,
      tournamentName: info?.tournamentName,
      slug: info?.slug,
      scoring: info?.scoring,
    };
    setSession(described);
    return described;
  };

  return {
    currentSession,
    isVolunteerDevice,
    clearSession,
    hasValidSession,
    tokenFor,
    requestSession,
    setSession,
  };
});
