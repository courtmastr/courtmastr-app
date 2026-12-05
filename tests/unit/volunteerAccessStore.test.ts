import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { apiFail, apiOk } from '../setup/mockApi';

const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), PUT: vi.fn(), PATCH: vi.fn(), DELETE: vi.fn() }));

vi.mock('@/services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/api')>()),
  api,
}));

describe('volunteer access store', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
    sessionStorage.clear();
    Object.values(api).forEach((fn) => fn.mockReset());
  });

  it('exchanges the PIN for a session kept in sessionStorage only', async () => {
    api.POST.mockResolvedValueOnce(apiOk({
      tournamentId: 't1',
      role: 'checkin',
      sessionToken: 'signed-token',
      mode: 'kiosk',
      pinRevision: 2,
      expiresAtMs: Date.now() + 60_000,
    }, 201));
    api.GET.mockResolvedValueOnce(apiOk({ tournamentId: 't1', role: 'checkin', expiresAtMs: Date.now() + 60_000, tournamentName: 'Spring Open' }));

    const { useVolunteerAccessStore } = await import('@/stores/volunteerAccess');
    const store = useVolunteerAccessStore();

    const session = await store.requestSession({ tournamentId: 't1', role: 'checkin', pin: '482913', mode: 'kiosk' });

    expect(api.POST).toHaveBeenCalledWith('/public/volunteer-sessions', {
      body: { tournamentId: 't1', role: 'checkin', pin: '482913', mode: 'kiosk', deviceLabel: undefined },
    });
    expect(api.GET).toHaveBeenCalledWith('/volunteer-sessions/current', { headers: { Authorization: 'Bearer signed-token' } });
    expect(session).toMatchObject({ mode: 'kiosk', tournamentName: 'Spring Open' });
    expect(store.hasValidSession('t1', 'checkin')).toBe(true);
    expect(store.tokenFor('t1', 'checkin')).toBe('signed-token');
    expect(sessionStorage.getItem('courtmastr.volunteer.session')).toContain('"role":"checkin"');
    expect(localStorage.length).toBe(0);
  });

  it('sends the scanned court QR code with the PIN, so a scorekeeper gets in through a PIN lock', async () => {
    api.POST.mockResolvedValueOnce(apiOk({ tournamentId: 't1', role: 'scorekeeper', sessionToken: 'signed-token', mode: 'staff', pinRevision: 1, expiresAtMs: Date.now() + 60_000 }, 201));
    api.GET.mockResolvedValueOnce(apiOk({ tournamentId: 't1', role: 'scorekeeper', expiresAtMs: Date.now() + 60_000 }));

    const { useVolunteerAccessStore } = await import('@/stores/volunteerAccess');
    await useVolunteerAccessStore().requestSession({ tournamentId: 't1', role: 'scorekeeper', pin: '482913', linkCode: 'cml1.payload.signature' });

    expect(api.POST).toHaveBeenCalledWith('/public/volunteer-sessions', {
      body: { tournamentId: 't1', role: 'scorekeeper', pin: '482913', mode: 'staff', deviceLabel: undefined, linkCode: 'cml1.payload.signature' },
    });
  });

  it("keeps the tournament's scoring from the session description, so the scorer knows when a game is won", async () => {
    api.POST.mockResolvedValueOnce(apiOk({
      tournamentId: 't1', role: 'scorekeeper', sessionToken: 'signed-token', mode: 'staff', pinRevision: 1, expiresAtMs: Date.now() + 60_000,
    }, 201));
    api.GET.mockResolvedValueOnce(apiOk({
      tournamentId: 't1', role: 'scorekeeper', expiresAtMs: Date.now() + 60_000,
      scoring: { gamesPerMatch: 1, pointsToWin: 11, mustWinBy: 1, maxPoints: null },
    }));
    const { useVolunteerAccessStore } = await import('@/stores/volunteerAccess');
    const store = useVolunteerAccessStore();

    const session = await store.requestSession({ tournamentId: 't1', role: 'scorekeeper', pin: '482913' });

    expect(session.scoring).toEqual({ gamesPerMatch: 1, pointsToWin: 11, mustWinBy: 1, maxPoints: null });
    expect(store.currentSession?.scoring).toEqual({ gamesPerMatch: 1, pointsToWin: 11, mustWinBy: 1, maxPoints: null });
  });

  it('does not keep a session when the PIN is rejected', async () => {
    api.POST.mockResolvedValueOnce(apiFail(401, { code: 'invalid_pin', detail: 'PIN is incorrect' }));
    const { useVolunteerAccessStore } = await import('@/stores/volunteerAccess');
    const store = useVolunteerAccessStore();

    await expect(store.requestSession({ tournamentId: 't1', role: 'checkin', pin: '000000' })).rejects.toMatchObject({ status: 401 });
    expect(store.hasValidSession('t1', 'checkin')).toBe(false);
  });

  it('signs the session out on the server when cleared', async () => {
    api.DELETE.mockResolvedValueOnce(apiOk(undefined, 204));
    const { useVolunteerAccessStore } = await import('@/stores/volunteerAccess');
    const store = useVolunteerAccessStore();
    store.setSession({ tournamentId: 't1', role: 'scorekeeper', sessionToken: 'tok', pinRevision: 1, expiresAtMs: Date.now() + 60_000 });

    store.clearSession();

    expect(store.currentSession).toBeNull();
    expect(api.DELETE).toHaveBeenCalledWith('/volunteer-sessions/current', { headers: { Authorization: 'Bearer tok' } });
  });

  it('asks for the PIN again when the session expires while the page stays open (#147)', async () => {
    vi.useFakeTimers();
    try {
      const { useVolunteerAccessStore } = await import('@/stores/volunteerAccess');
      const { authHeadersFor, VolunteerSessionExpiredError } = await import('@/stores/matchApiSupport');
      const store = useVolunteerAccessStore();
      store.setSession({ tournamentId: 't1', role: 'scorekeeper', sessionToken: 'tok', pinRevision: 1, expiresAtMs: Date.now() + 60_000 });
      expect(authHeadersFor('t1')).toEqual({ Authorization: 'Bearer tok' });

      vi.advanceTimersByTime(61_000);

      // Not a fall-through to the signed-in user's credentials: the device is still a volunteer device.
      expect(() => authHeadersFor('t1')).toThrow(VolunteerSessionExpiredError);
      expect(store.isVolunteerDevice).toBe(true);
      expect(store.currentSession).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
