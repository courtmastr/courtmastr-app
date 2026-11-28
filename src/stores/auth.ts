// Auth Store — who is signed in and what they may do (ADR-001 4.4, E8).
// The identity comes from an AuthProvider (Cognito, or the local dev issuer); the profile, platform role and
// every org/tournament membership come from GET /me. The client never chooses or writes a role (SEC-01).
import { defineStore } from 'pinia';
import { ref, computed } from 'vue';
import { api, call, isApiErrorWith, onUnauthorized, setAccessTokenProvider, toDate, type Schema } from '@/services/api';
import { useVolunteerAccessStore } from '@/stores/volunteerAccess';
import { authErrorMessage, getAuthProvider, type AuthProvider, type AuthSession, type DevPersona } from '@/services/auth';
import type { User, UserRole } from '@/types';
import { logger } from '@/utils/logger';

type Me = Schema<'Me'>;
type ApiUser = Schema<'User'>;
export type OrgMembership = Schema<'OrgMembershipSummary'>;
export type TournamentMembership = Schema<'TournamentMembershipSummary'>;
export type TournamentMemberRole = TournamentMembership['role'];

export const mapApiUser = (user: ApiUser, effectiveRole?: UserRole): User => ({
  id: user.id,
  email: user.email,
  displayName: user.displayName,
  phone: user.phone,
  role: effectiveRole ?? user.role,
  photoUrl: user.photoUrl,
  isActive: user.isActive,
  lastLoginAt: toDate(user.lastLoginAt),
  createdAt: toDate(user.createdAt) ?? new Date(),
  updatedAt: toDate(user.updatedAt) ?? new Date(),
  activeOrgId: user.activeOrgId ?? null,
  ...(user.accessRole ? { accessRole: user.accessRole } : {}),
  ...(user.orgIds ? { orgIds: user.orgIds } : {}),
});

/**
 * The role the UI shows and gates menus on. Only `admin` is a platform grant; the others summarize memberships
 * the server owns (org admin/organizer or tournament organizer -> organizer; scorekeeper/check-in -> scorekeeper).
 */
export const effectiveRoleOf = (me: Me): UserRole => {
  if (me.user.role === 'admin') return 'admin';
  if (me.orgs.length > 0 || me.tournaments.some((t) => t.role === 'organizer')) return 'organizer';
  if (me.tournaments.length > 0) return 'scorekeeper';
  if (me.playerId) return 'player';
  return 'viewer';
};

const SESSION_ENDED_MESSAGE = 'Your session has ended. Please sign in again.';

export const useAuthStore = defineStore('auth', () => {
  let authInitPromise: Promise<void> | null = null;
  let provider: AuthProvider | null = null;

  // State
  const currentUser = ref<User | null>(null);
  const me = ref<Me | null>(null);
  const session = ref<AuthSession | null>(null);
  const providerKind = ref<AuthProvider['kind'] | null>(null);
  const devPersonas = ref<readonly DevPersona[]>([]);
  const googleAvailable = ref(false);
  const loading = ref(true);
  const error = ref<string | null>(null);

  // Getters
  const orgMemberships = computed<OrgMembership[]>(() => me.value?.orgs ?? []);
  const tournamentMemberships = computed<TournamentMembership[]>(() => me.value?.tournaments ?? []);
  const isAuthenticated = computed(() => !!currentUser.value);
  const isSuperAdmin = computed(() => me.value?.user.role === 'admin');
  /** Can run tournaments somewhere: platform admin, any org membership, or organizer of some tournament. */
  const isOrganizer = computed(
    () => isSuperAdmin.value || orgMemberships.value.length > 0 || tournamentMemberships.value.some((t) => t.role === 'organizer'),
  );
  /** Staff with management rights somewhere (kept for the existing menus; per-tournament checks use canManageTournament). */
  const isAdmin = computed(() => isOrganizer.value);
  const isScorekeeper = computed(() => isOrganizer.value || tournamentMemberships.value.length > 0);
  const isPlayer = computed(() => !!me.value?.playerId);
  const isViewer = computed(() => !!currentUser.value);
  const userRole = computed<UserRole>(() => (me.value ? effectiveRoleOf(me.value) : 'viewer'));
  const playerId = computed(() => me.value?.playerId ?? null);
  /** Where sign-in and sign-up land (#248, item 22): staff on their tournaments, everyone else on the player dashboard. */
  const landingPath = computed(() => (isScorekeeper.value ? '/tournaments' : '/dashboard'));

  const tournamentRole = (tournamentId: string): TournamentMemberRole | null =>
    tournamentMemberships.value.find((t) => t.tournamentId === tournamentId)?.role ?? null;

  const orgRole = (orgId: string | null | undefined): OrgMembership['role'] | null =>
    orgId ? orgMemberships.value.find((o) => o.orgId === orgId)?.role ?? null : null;

  /** Organizer rights on a tournament. `orgId` is the tournament's org when known (org admins manage its events). */
  const canManageTournament = (tournamentId: string, orgId?: string | null): boolean =>
    isSuperAdmin.value || tournamentRole(tournamentId) === 'organizer' || orgRole(orgId) === 'admin';

  const canScoreTournament = (tournamentId: string, orgId?: string | null): boolean =>
    canManageTournament(tournamentId, orgId) || tournamentRole(tournamentId) === 'scorekeeper';

  const canCheckInTournament = (tournamentId: string, orgId?: string | null): boolean =>
    canManageTournament(tournamentId, orgId) || tournamentRole(tournamentId) === 'checkin';

  const resolveProvider = async (): Promise<AuthProvider> => {
    if (provider) return provider;
    provider = await getAuthProvider();
    providerKind.value = provider.kind;
    devPersonas.value = provider.personas;
    googleAvailable.value = provider.supportsGoogle;
    setAccessTokenProvider(() => provider?.getAccessToken() ?? null);
    return provider;
  };

  const buildFallbackUser = (active: AuthSession): User => ({
    id: active.sub,
    email: active.email,
    displayName: active.displayName || active.email.split('@')[0] || 'User',
    role: 'viewer',
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  const applyMe = (next: Me): void => {
    me.value = next;
    currentUser.value = mapApiUser(next.user, effectiveRoleOf(next));
  };

  /** Loads /me, creating the profile on first sign-in. Never leaves a signed-in user without a currentUser (CP-020). */
  const loadProfile = async (active: AuthSession): Promise<void> => {
    try {
      try {
        applyMe(await call(api.GET('/me'), { toast: false, quietStatuses: [404] }));
      } catch (err) {
        if (!isApiErrorWith(err, { status: 404 })) throw err;
        const displayName = (active.displayName || active.email.split('@')[0] || 'Player').slice(0, 120);
        applyMe(await call(api.POST('/me', { body: { displayName } }), { toast: false }));
      }
      error.value = null;
    } catch (err) {
      if (isApiErrorWith(err, { status: 401 })) {
        // C-04: the API refused the new token; there is no session to fall back to.
        clearSession();
        error.value = SESSION_ENDED_MESSAGE;
        return;
      }
      logger.error('Error fetching user profile:', err);
      me.value = null;
      currentUser.value = buildFallbackUser(active);
      error.value = 'Signed in with limited access. Failed to load user profile.';
    }
  };

  const startSession = async (active: AuthSession): Promise<void> => {
    session.value = active;
    await loadProfile(active);
  };

  const clearSession = (): void => {
    session.value = null;
    me.value = null;
    currentUser.value = null;
  };

  /**
   * C-04: a 401 on the staff credential ends the session and sends the user to sign in, back to this page after.
   * On a PIN (volunteer) device the refused credential may be the volunteer token, which the scoring view's re-PIN
   * flow handles; there the session ends only when the staff token is gone too. The provider keeps its refresh
   * token (C-03), so a transient failure does not cost the stored session.
   */
  const handleUnauthorized = async (): Promise<void> => {
    if (!session.value) return;
    if (useVolunteerAccessStore().isVolunteerDevice && (await provider?.getAccessToken())) return;
    if (!session.value) return;
    logger.warn('API rejected the session token; the user must sign in again');
    clearSession();
    error.value = SESSION_ENDED_MESSAGE;
    const { default: router } = await import('@/router');
    const current = router.currentRoute.value;
    if (current.name === 'login' || current.meta.requiresAuth !== true) return;
    await router.push({ name: 'login', query: { redirect: current.fullPath } });
  };

  /** Restores the session after a reload — idempotent, safe to call multiple times. */
  function initAuth(): Promise<void> {
    if (authInitPromise) return authInitPromise;
    authInitPromise = (async () => {
      try {
        const active = await resolveProvider();
        onUnauthorized(() => {
          handleUnauthorized().catch((err: unknown) => logger.error('Error ending the refused session:', err));
        });
        const redirected = typeof window !== 'undefined' ? await active.completeRedirect(window.location.href).catch((err: unknown) => {
          error.value = authErrorMessage(err);
          return null;
        }) : null;
        const restored = redirected ?? (await active.restore());
        if (restored) await startSession(restored);
        else clearSession();
      } catch (err) {
        logger.error('Error restoring the session:', err);
        clearSession();
      } finally {
        loading.value = false;
      }
    })();
    return authInitPromise;
  }

  async function signIn(email: string, password: string): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
      const active = await resolveProvider();
      await startSession(await active.signInWithPassword(email, password));
    } catch (err: unknown) {
      handleAuthError(err);
    } finally {
      loading.value = false;
    }
  }

  /** Public sign-up creates a player-level account only (CP-060): the API has no role field on POST /me. */
  async function register(email: string, password: string, displayName: string): Promise<'signed_in' | 'confirmation_required'> {
    loading.value = true;
    error.value = null;
    try {
      const active = await resolveProvider();
      const result = await active.signUp(email, password, displayName);
      if (result.status === 'confirmation_required') return 'confirmation_required';
      await startSession({ ...result.session, displayName: displayName || result.session.displayName });
      if (me.value && displayName && me.value.user.displayName !== displayName) {
        await updateMyProfile({ displayName }).catch((err: unknown) => logger.warn('Profile name update after sign-up failed', err));
      }
      return 'signed_in';
    } catch (err: unknown) {
      handleAuthError(err);
    } finally {
      loading.value = false;
    }
  }

  async function confirmSignUp(email: string, code: string): Promise<void> {
    try {
      const active = await resolveProvider();
      await active.confirmSignUp(email, code);
    } catch (err: unknown) {
      handleAuthError(err);
    }
  }

  async function signInWithGoogle(): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
      const active = await resolveProvider();
      const result = await active.signInWithGoogle();
      if (result) await startSession(result);
    } catch (err: unknown) {
      handleAuthError(err);
    } finally {
      loading.value = false;
    }
  }

  async function signOut(): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
      const active = await resolveProvider();
      await active.signOut();
      clearSession();
      // C-08: every store keeps the previous user's data in memory (players, registrations, the current org, match
      // copies, the realtime socket). A full page load to the home page drops all of it; the score outbox lives in
      // IndexedDB and survives it.
      window.location.assign('/');
    } catch (err: unknown) {
      error.value = err instanceof Error ? err.message : 'Failed to sign out';
      throw err;
    } finally {
      loading.value = false;
    }
  }

  /** Re-reads /me (after a membership or role change). */
  async function refreshMe(): Promise<void> {
    if (!session.value) return;
    applyMe(await call(api.GET('/me'), { toast: 'Failed to refresh your profile' }));
  }

  async function updateMyProfile(updates: Schema<'UserProfileUpdate'>): Promise<void> {
    const user = await call(api.PATCH('/me', { body: updates }), { toast: 'Failed to update your profile' });
    if (me.value) applyMe({ ...me.value, user });
  }

  /** Changes the signed-in user's password. Errors keep their AuthProviderError code for the caller to word. */
  async function changePassword(currentPassword: string, newPassword: string): Promise<void> {
    const active = await resolveProvider();
    await active.changePassword(currentPassword, newPassword);
  }

  function clearError(): void {
    error.value = null;
  }

  function handleAuthError(err: unknown): never {
    error.value = authErrorMessage(err);
    throw err;
  }

  return {
    // State
    currentUser,
    me,
    session,
    providerKind,
    devPersonas,
    googleAvailable,
    loading,
    error,
    // Getters
    orgMemberships,
    tournamentMemberships,
    isAuthenticated,
    isAdmin,
    isSuperAdmin,
    isOrganizer,
    isScorekeeper,
    isPlayer,
    isViewer,
    userRole,
    playerId,
    landingPath,
    tournamentRole,
    orgRole,
    canManageTournament,
    canScoreTournament,
    canCheckInTournament,
    // Actions
    initAuth,
    signIn,
    register,
    confirmSignUp,
    signInWithGoogle,
    signOut,
    refreshMe,
    updateMyProfile,
    changePassword,
    clearError,
  };
});
