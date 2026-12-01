import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Router } from 'vue-router';
import type { UserRole, VolunteerRole } from '@/types';
import {
  createAuthStoreMock,
  createGuestAuthStoreMock,
  type MockAuthStore,
  createVolunteerAccessStoreMock,
  type MockVolunteerAccessStore,
} from '@tests/unit/helpers/store-mocks';

interface GuardAuthState {
  isAuthenticated?: boolean;
  isAdmin?: boolean;
  isScorekeeper?: boolean;
  loading?: boolean;
  role?: UserRole;
}

interface GuardResult {
  type: 'allow' | 'redirect';
  name: string | null;
  fullPath: string;
  authStore: MockAuthStore;
  volunteerStore: MockVolunteerAccessStore;
}

const ROUTER_GUARD_TEST_TIMEOUT_MS = 15_000;

const createAuthState = (state: GuardAuthState): MockAuthStore => {
  const isAuthenticated = state.isAuthenticated ?? true;

  if (!isAuthenticated) {
    return createGuestAuthStoreMock({
      loading: state.loading ?? false,
      initAuth: vi.fn().mockResolvedValue(undefined),
    });
  }

  const role = state.role
    ?? (state.isAdmin ? 'admin' : state.isScorekeeper ? 'scorekeeper' : 'viewer');

  return createAuthStoreMock({
    loading: state.loading ?? false,
    userRole: role,
    isAuthenticated: true,
    isAdmin: state.isAdmin ?? (role === 'admin' || role === 'organizer'),
    isScorekeeper: state.isScorekeeper ?? (role === 'scorekeeper' || role === 'organizer' || role === 'admin'),
    initAuth: vi.fn().mockResolvedValue(undefined),
  });
};

const createVolunteerState = (
  hasSession = false,
  role: VolunteerRole = 'checkin',
): MockVolunteerAccessStore => createVolunteerAccessStoreMock({
  currentSession: hasSession
    ? {
        tournamentId: 't1',
        role,
        sessionToken: 'signed-token',
        pinRevision: 1,
        expiresAtMs: Date.now() + 60_000,
      }
    : null,
  hasValidSession: vi.fn().mockImplementation((tournamentId: string, volunteerRole: VolunteerRole) => (
    hasSession && tournamentId === 't1' && volunteerRole === role
  )),
});

const loadRouter = async (
  authStore: MockAuthStore,
  volunteerStore: MockVolunteerAccessStore,
): Promise<Router> => {
  vi.resetModules();
  vi.doMock('@/stores/auth', () => ({
    useAuthStore: () => authStore,
  }));
  vi.doMock('@/stores/notifications', () => ({
    useNotificationStore: () => ({ showToast: vi.fn() }),
  }));
  vi.doMock('@/stores/volunteerAccess', () => ({
    useVolunteerAccessStore: () => volunteerStore,
  }));
  // Legacy spectator links resolve their tournament id to the public page slug (#297).
  vi.doMock('@/services/publicReadModels', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/services/publicReadModels')>()),
    resolveSlugForTournamentId: vi.fn().mockResolvedValue('spring-open'),
  }));

  const routerModule = await import('@/router');
  return routerModule.default;
};

const runGuard = async (
  path: string,
  state: GuardAuthState = {},
  volunteerSession = false,
  volunteerRole: VolunteerRole = 'checkin',
): Promise<GuardResult> => {
  const authStore = createAuthState(state);
  const volunteerStore = createVolunteerState(volunteerSession, volunteerRole);
  const router = await loadRouter(authStore, volunteerStore);

  await router.push(path).catch(() => undefined);
  await router.isReady();

  const current = router.currentRoute.value;
  const isAllow = current.fullPath === path;

  return {
    type: isAllow ? 'allow' : 'redirect',
    name: current.name ? String(current.name) : null,
    fullPath: current.fullPath,
    authStore,
    volunteerStore,
  };
};

describe('router auth guards', () => {
  beforeEach(() => {
    window.history.replaceState({}, '', '/');
  });

  afterEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it('bypasses auth for overlay and obs routes', async () => {
    const overlayRoute = await runGuard('/overlay/t1/court/c1', { isAuthenticated: false });
    expect(overlayRoute.type).toBe('allow');

    const obsRoute = await runGuard('/obs/t1/scoreboard', { isAuthenticated: false });
    expect(obsRoute.type).toBe('allow');
  }, ROUTER_GUARD_TEST_TIMEOUT_MS);

  it('allows unauthenticated access to public marketing routes', async () => {
    const aboutRoute = await runGuard('/about', { isAuthenticated: false });
    expect(aboutRoute.type).toBe('allow');

    const pricingRoute = await runGuard('/pricing', { isAuthenticated: false });
    expect(pricingRoute.type).toBe('allow');

    const privacyRoute = await runGuard('/privacy', { isAuthenticated: false });
    expect(privacyRoute.type).toBe('allow');

    const termsRoute = await runGuard('/terms', { isAuthenticated: false });
    expect(termsRoute.type).toBe('allow');

    // The legacy landing page sends spectators to the one public home (#297).
    const landingRoute = await runGuard('/tournaments/t1/landing', { isAuthenticated: false });
    expect(landingRoute.name).toBe('tournament-public-page');
    expect(landingRoute.fullPath).toBe('/t/spring-open');

    const championsRoute = await runGuard('/tournaments/t1/champions', { isAuthenticated: false });
    expect(championsRoute.type).toBe('allow');

    const helpRoute = await runGuard('/help', { isAuthenticated: false });
    expect(helpRoute.type).toBe('allow');

    const helpTopicRoute = await runGuard('/help/score-matches', { isAuthenticated: false });
    expect(helpTopicRoute.type).toBe('allow');
    expect(helpTopicRoute.name).toBe('help-topic');
  }, ROUTER_GUARD_TEST_TIMEOUT_MS);

  it('redirects legacy spectator pages to the matching tab of /t/<slug> and keeps venue-screen views (#284, #297)', async () => {
    const bracket = await runGuard('/tournaments/t1/bracket?category=cat-1', { isAuthenticated: false });
    expect(bracket.fullPath).toBe('/t/spring-open?tab=bracket&category=cat-1');

    const schedule = await runGuard('/tournaments/t1/schedule', { isAuthenticated: false });
    expect(schedule.fullPath).toBe('/t/spring-open');

    const score = await runGuard('/tournaments/t1/score', { isAuthenticated: false });
    expect(score.fullPath).toBe('/t/spring-open');

    const display = await runGuard('/tournaments/t1/schedule?view=display', { isAuthenticated: false });
    expect(display.type).toBe('allow');
    expect(display.name).toBe('public-schedule');

    const embed = await runGuard('/tournaments/t1/bracket?embed=true', { isAuthenticated: false });
    expect(embed.type).toBe('allow');
    expect(embed.name).toBe('public-bracket');
  }, ROUTER_GUARD_TEST_TIMEOUT_MS);

  it('opens only the embed pages inside a frame (#231)', async () => {
    vi.doMock('@/router/embed', async (importOriginal) => ({
      ...(await importOriginal<typeof import('@/router/embed')>()),
      isFramed: () => true,
    }));
    try {
      const schedule = await runGuard('/tournaments/t1/schedule?embed=true', { isAuthenticated: false });
      expect(schedule.type).toBe('allow');
      expect(schedule.name).toBe('public-schedule');

      const live = await runGuard('/tournaments/t1/live?embed=true', { isAuthenticated: false });
      expect(live.name).toBe('public-schedule');
      expect(live.fullPath).toBe('/tournaments/t1/schedule?embed=true&view=display');

      const bracket = await runGuard('/tournaments/t1/bracket?embed=true', { isAuthenticated: false });
      expect(bracket.name).toBe('public-bracket');

      // From an open embed, the admin app and the non-embed public pages never render in the frame.
      const router = await loadRouter(createAuthState({ isAuthenticated: true, isAdmin: true }), createVolunteerState());
      await router.push('/tournaments/t1/schedule?embed=true');
      await router.isReady();
      for (const path of ['/dashboard', '/login', '/tournaments/t1', '/tournaments/t1/schedule', '/t/spring-open']) {
        await router.push(path).catch(() => undefined);
        expect(router.currentRoute.value.fullPath, path).toBe('/tournaments/t1/schedule?embed=true');
      }
    } finally {
      vi.doUnmock('@/router/embed');
    }
  }, ROUTER_GUARD_TEST_TIMEOUT_MS);

  it('registers help routes before organization slug routes', async () => {
    const result = await runGuard('/help/run-a-tournament', { isAuthenticated: false });

    expect(result.type).toBe('allow');
    expect(result.name).toBe('help-topic');
  }, ROUTER_GUARD_TEST_TIMEOUT_MS);

  it('blocks non-web-admin users from /admin/reviews and allows admin users', async () => {
    const organizerResult = await runGuard('/admin/reviews', {
      isAuthenticated: true,
      role: 'organizer',
      isAdmin: true,
    });
    expect(organizerResult.type).toBe('redirect');
    expect(organizerResult.name).toBe('dashboard');

    const adminResult = await runGuard('/admin/reviews', {
      isAuthenticated: true,
      role: 'admin',
      isAdmin: true,
    });
    expect(adminResult.type).toBe('allow');
  });

  it('guards /super/users with requiresWebAdmin', async () => {
    const organizerResult = await runGuard('/super/users', {
      isAuthenticated: true,
      role: 'organizer',
      isAdmin: true,
    });
    expect(organizerResult.type).toBe('redirect');
    expect(organizerResult.name).toBe('dashboard');

    const adminResult = await runGuard('/super/users', {
      isAuthenticated: true,
      role: 'admin',
      isAdmin: true,
    });
    expect(adminResult.type).toBe('allow');
    expect(adminResult.name).toBe('super-users');
  }, ROUTER_GUARD_TEST_TIMEOUT_MS);

  it('keeps the legacy public schedule link public and puts the planner behind sign-in (spec 03 3c)', async () => {
    const legacy = await runGuard('/tournaments/t1/schedule', { isAuthenticated: false });
    expect(legacy.fullPath).toBe('/t/spring-open');
    const display = await runGuard('/tournaments/t1/schedule?view=display', { isAuthenticated: false });
    expect(display.name).toBe('public-schedule');

    const signedOut = await runGuard('/tournaments/t1/planner', { isAuthenticated: false });
    expect(signedOut.name).toBe('login');
    expect(signedOut.fullPath).toContain('redirect=/tournaments/t1/planner');

    const organizer = await runGuard('/tournaments/t1/planner', { isAuthenticated: true, role: 'admin', isAdmin: true });
    expect(organizer.type).toBe('allow');
    expect(organizer.name).toBe('schedule-planner');
  }, ROUTER_GUARD_TEST_TIMEOUT_MS);

  it('redirects unauthenticated users to login for protected routes', async () => {
    const result = await runGuard('/tournaments/t1/checkin', { isAuthenticated: false });

    expect(result.type).toBe('redirect');
    expect(result.name).toBe('login');
    expect(result.fullPath).toContain('/login');
    expect(result.fullPath).toContain('redirect=/tournaments/t1/checkin');
  });

  it('redirects non-admin users away from admin-only routes', async () => {
    const result = await runGuard('/tournaments/t1/checkin', {
      isAuthenticated: true,
      isAdmin: false,
      role: 'viewer',
    });

    expect(result.type).toBe('redirect');
    expect(result.fullPath).toBe('/t/spring-open?tab=bracket');
  });

  it('allows admins into player merge and redirects viewers', async () => {
    const adminResult = await runGuard('/players/merge', {
      isAuthenticated: true,
      isAdmin: true,
      role: 'admin',
    });
    expect(adminResult.type).toBe('allow');

    const viewerResult = await runGuard('/players/merge', {
      isAuthenticated: true,
      isAdmin: false,
      role: 'viewer',
    });
    expect(viewerResult.type).toBe('redirect');
    expect(viewerResult.name).toBe('dashboard');
  });

  it('allows scorekeepers into scoring routes and blocks viewers', async () => {
    const scorekeeper = await runGuard('/tournaments/t1/matches', {
      isAuthenticated: true,
      isScorekeeper: true,
      role: 'scorekeeper',
    });

    expect(scorekeeper.type).toBe('allow');

    const viewer = await runGuard('/tournaments/t1/matches', {
      isAuthenticated: true,
      isScorekeeper: false,
      isAdmin: false,
      role: 'viewer',
    });

    expect(viewer.type).toBe('redirect');
    expect(viewer.fullPath).toBe('/t/spring-open?tab=bracket');
  });

  it('lets tournament staff into the tournament dashboard and sends non-members away', async () => {
    const staff = await runGuard('/tournaments/t1', { isAuthenticated: true, isScorekeeper: true, role: 'scorekeeper' });
    expect(staff.type).toBe('allow');

    const outsider = await runGuard('/tournaments/t1', { isAuthenticated: true, isScorekeeper: false, isAdmin: false, role: 'viewer' });
    expect(outsider.type).toBe('redirect');
    expect(outsider.fullPath).toBe('/t/spring-open?tab=bracket');
  });

  it('requires a matching volunteer session for kiosk routes', async () => {
    const allowed = await runGuard('/tournaments/t1/checkin-kiosk', { isAuthenticated: false }, true, 'checkin');
    expect(allowed.type).toBe('allow');

    const redirected = await runGuard('/tournaments/t1/checkin-kiosk', { isAuthenticated: false }, false, 'checkin');
    expect(redirected.type).toBe('redirect');
    expect(redirected.name).toBe('volunteer-checkin-access');
  });

  it('requires a matching volunteer session for volunteer scoring detail routes', async () => {
    const allowed = await runGuard(
      '/tournaments/t1/scoring-kiosk/matches/m1/score?category=cat-1',
      { isAuthenticated: false },
      true,
      'scorekeeper'
    );
    expect(allowed.type).toBe('allow');

    const redirected = await runGuard(
      '/tournaments/t1/scoring-kiosk/matches/m1/score?category=cat-1',
      { isAuthenticated: false },
      false,
      'scorekeeper'
    );
    expect(redirected.type).toBe('redirect');
    expect(redirected.name).toBe('volunteer-scoring-access');
  });

  it('shows "Page not found" for an unknown URL and keeps the URL (#304)', async () => {
    const result = await runGuard('/nonexistent/page', { isAuthenticated: false });
    expect(result.type).toBe('allow');
    expect(result.name).toBe('not-found');
    expect(document.title).toBe('Page not found · CourtMastr');
  }, ROUTER_GUARD_TEST_TIMEOUT_MS);

  it('titles staff pages "{Page} · CourtMastr" (#304)', async () => {
    await runGuard('/tournaments', { isAdmin: true });
    expect(document.title).toBe('Tournaments · CourtMastr');
  }, ROUTER_GUARD_TEST_TIMEOUT_MS);

  it('initializes auth when the store is still loading', async () => {
    const result = await runGuard('/tournaments', {
      isAuthenticated: true,
      loading: true,
      role: 'viewer',
    });

    expect(result.authStore.initAuth).toHaveBeenCalledTimes(1);
    expect(result.type).toBe('allow');
  });

  it('sends a reloaded scorer whose stored volunteer session has expired to the PIN page, keeping the target (#147)', async () => {
    // The real volunteer store this time: it reads the session the previous page load left in sessionStorage.
    window.sessionStorage.setItem('courtmastr.volunteer.session', JSON.stringify({
      tournamentId: 't1',
      role: 'scorekeeper',
      sessionToken: 'signed-token',
      pinRevision: 1,
      expiresAtMs: Date.now() - 60_000,
    }));
    vi.resetModules();
    const authStore = createAuthState({ isAuthenticated: false });
    vi.doMock('@/stores/auth', () => ({ useAuthStore: () => authStore }));
    vi.doUnmock('@/stores/volunteerAccess');
    const { createPinia, setActivePinia } = await import('pinia');
    setActivePinia(createPinia());
    const router = (await import('@/router')).default;
    const target = '/tournaments/t1/scoring-kiosk/matches/m1/score';

    try {
      await router.push(target).catch(() => undefined);
      await router.isReady();

      const current = router.currentRoute.value;
      expect(current.name).toBe('volunteer-scoring-access');
      expect(current.params.tournamentId).toBe('t1');
      expect(current.query.redirect).toBe(target);
      // The expired session is dropped, not reused.
      expect(window.sessionStorage.getItem('courtmastr.volunteer.session')).toBeNull();
    } finally {
      window.sessionStorage.clear();
    }
  }, ROUTER_GUARD_TEST_TIMEOUT_MS);
});
