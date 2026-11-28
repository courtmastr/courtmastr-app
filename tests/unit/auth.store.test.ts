// Auth store (C-04): a 401 on the staff credential ends the session and routes to sign-in, without breaking the
// volunteer (PIN) re-entry flow or looping on the login page.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { AuthProviderError, type AuthProvider, type AuthSession } from '@/services/auth/AuthProvider';

const deps = vi.hoisted(() => ({
  meStatus: 200,
  token: 'access-1' as string | null,
  isVolunteerDevice: false,
  route: { name: 'tournament-match-score', fullPath: '/tournaments/t1/matches/m1/score?category=c1', meta: { requiresAuth: true } as Record<string, unknown> },
  push: vi.fn(),
}));

const session: AuthSession = { sub: 'u1', email: 'staff@example.com', accessToken: 'access-1', expiresAtMs: Date.now() + 3_600_000 };

const me = {
  user: { id: 'u1', email: 'staff@example.com', displayName: 'Staff', role: 'viewer', isActive: true, createdAt: '2026-11-01T09:00:00.000Z', updatedAt: '2026-11-01T09:00:00.000Z' },
  orgs: [],
  tournaments: [{ tournamentId: 't1', role: 'scorekeeper' }],
};

vi.mock('@/services/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/api')>();
  const answer = (): Promise<unknown> =>
    Promise.resolve(
      deps.meStatus === 200
        ? { data: me, response: { ok: true, status: 200 } }
        : { error: { status: deps.meStatus, code: 'UNAUTHORIZED', title: 'Unauthorized' }, response: { ok: false, status: deps.meStatus } },
    );
  return { ...actual, api: { GET: answer, POST: answer, PATCH: answer } };
});

const provider: AuthProvider = {
  kind: 'cognito',
  supportsGoogle: false,
  personas: [],
  restore: async () => session,
  signInWithPassword: async () => session,
  signUp: async () => ({ status: 'signed_in', session }),
  confirmSignUp: async () => undefined,
  signInWithGoogle: async () => null,
  completeRedirect: async () => null,
  getAccessToken: async () => deps.token,
  signOut: async () => undefined,
  changePassword: async (current: string) => {
    if (current !== 'right-password') throw new AuthProviderError('invalid_credentials', 'Incorrect username or password.');
  },
};

vi.mock('@/services/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/auth')>()),
  getAuthProvider: async () => provider,
}));

vi.mock('@/stores/volunteerAccess', () => ({
  useVolunteerAccessStore: () => ({ isVolunteerDevice: deps.isVolunteerDevice }),
}));

vi.mock('@/router', () => ({
  default: { currentRoute: { get value() { return deps.route; } }, push: deps.push },
}));

/** Any authenticated API call answering 401 (it notifies the onUnauthorized listeners). */
const refused = async (): Promise<void> => {
  const { call } = await import('@/services/api');
  await call(Promise.resolve({ error: { status: 401, code: 'UNAUTHORIZED', title: 'Unauthorized' }, response: { ok: false, status: 401 } as Response }), { toast: false }).catch(() => undefined);
};

const signedIn = async () => {
  const { useAuthStore } = await import('@/stores/auth');
  const store = useAuthStore();
  await store.initAuth();
  expect(store.isAuthenticated).toBe(true);
  return store;
};

describe('auth store: refused staff credential (C-04)', () => {
  beforeEach(() => {
    vi.resetModules();
    setActivePinia(createPinia());
    deps.meStatus = 200;
    deps.token = 'access-1';
    deps.isVolunteerDevice = false;
    deps.route = { name: 'tournament-match-score', fullPath: '/tournaments/t1/matches/m1/score?category=c1', meta: { requiresAuth: true } };
    deps.push.mockReset();
  });

  it('ends the session on a staff 401 and routes to sign-in with a redirect back', async () => {
    const store = await signedIn();

    await refused();

    expect(store.isAuthenticated).toBe(false);
    expect(store.session).toBeNull();
    await vi.waitFor(() => expect(deps.push).toHaveBeenCalledWith({ name: 'login', query: { redirect: '/tournaments/t1/matches/m1/score?category=c1' } }));
    expect(store.error).toMatch(/sign in again/i);
  });

  it('reloads the app on sign-out so no store keeps the previous user\'s data (C-08)', async () => {
    const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => undefined);
    const store = await signedIn();

    await store.signOut();

    expect(store.session).toBeNull();
    expect(assign).toHaveBeenCalledWith('/');
    assign.mockRestore();
  });

  it('does not redirect from the login page or from a public page (no loop)', async () => {
    deps.route = { name: 'login', fullPath: '/login?redirect=%2Ftournaments', meta: { requiresAuth: false, guestOnly: true } };
    const store = await signedIn();
    await refused();
    expect(store.isAuthenticated).toBe(false);

    deps.route = { name: 'public-tournament', fullPath: '/t/spring', meta: { requiresAuth: false } };
    await refused(); // already signed out: ignored
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(deps.push).not.toHaveBeenCalled();
  });

  it('leaves a PIN device signed in while the staff token is still valid (the re-PIN flow handles it)', async () => {
    deps.isVolunteerDevice = true;
    const store = await signedIn();

    await refused();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(store.isAuthenticated).toBe(true);
    expect(deps.push).not.toHaveBeenCalled();
  });

  it('ends the session on a PIN device when the staff token is gone too', async () => {
    deps.isVolunteerDevice = true;
    const store = await signedIn();
    deps.token = null;

    await refused();

    await vi.waitFor(() => expect(store.isAuthenticated).toBe(false));
    await vi.waitFor(() => expect(deps.push).toHaveBeenCalledWith(expect.objectContaining({ name: 'login' })));
  });

  it('does not invent a fallback user when GET /me refuses a fresh sign-in', async () => {
    const { useAuthStore } = await import('@/stores/auth');
    const store = useAuthStore();
    await store.initAuth(); // restored session
    deps.meStatus = 401;
    deps.route = { name: 'login', fullPath: '/login', meta: { requiresAuth: false, guestOnly: true } };

    await store.signIn('staff@example.com', 'pw');

    expect(store.isAuthenticated).toBe(false);
    expect(store.session).toBeNull();
    expect(store.error).toMatch(/sign in again/i);
    expect(deps.push).not.toHaveBeenCalled();
  });

  it('changes the password through the provider and passes its error code through', async () => {
    const store = await signedIn();
    await expect(store.changePassword('right-password', 'new-password-1')).resolves.toBeUndefined();
    await expect(store.changePassword('wrong', 'new-password-1')).rejects.toMatchObject({ code: 'invalid_credentials' });
    // A failed password change is not a sign-in failure: the session and the sign-in error stay as they were.
    expect(store.isAuthenticated).toBe(true);
    expect(store.error).toBeNull();
  });
});
