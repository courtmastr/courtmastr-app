import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import type { Player, VolunteerSession } from '@/types';
import { mapRegistration } from '@/services/apiMappers';
import { apiOk } from '../setup/mockApi';

const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), PUT: vi.fn(), PATCH: vi.fn(), DELETE: vi.fn() }));

const runtime = vi.hoisted(() => ({
  authenticated: true,
  volunteerSession: null as VolunteerSession | null,
}));

vi.mock('@/services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/api')>()),
  api,
}));

vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({
    currentUser: runtime.authenticated ? { id: 'user-1', role: 'admin' } : null,
    isAuthenticated: runtime.authenticated,
  }),
}));

vi.mock('@/stores/volunteerAccess', () => ({
  useVolunteerAccessStore: () => ({
    tokenFor: (tournamentId: string, role?: string) =>
      runtime.volunteerSession?.tournamentId === tournamentId && (!role || runtime.volunteerSession.role === role)
        ? runtime.volunteerSession.sessionToken
        : null,
  }),
}));

const apiRegistration = (overrides: Record<string, unknown> = {}) => ({
  id: 'reg-1',
  tournamentId: 't1',
  categoryId: 'cat-1',
  participantType: 'player',
  playerId: 'p1',
  status: 'approved',
  registeredBy: 'user-1',
  registeredAt: '2026-11-01T10:00:00.000Z',
  ...overrides,
});

const apiPlayer = (overrides: Record<string, unknown> = {}) => ({
  id: 'tp-1',
  firstName: 'Aanya',
  lastName: 'Khan',
  email: 'aanya@example.com',
  globalPlayerId: 'gp-1',
  createdAt: '2026-11-01T10:00:00.000Z',
  updatedAt: '2026-11-01T10:00:00.000Z',
  ...overrides,
});

const getBasePlayer = (): Omit<Player, 'id' | 'createdAt' | 'updatedAt'> => ({
  firstName: 'Aanya',
  lastName: 'Khan',
  email: 'aanya@example.com',
  phone: '555-1000',
  skillLevel: 6,
});

const loadStore = async () => {
  const { useRegistrationStore } = await import('@/stores/registrations');
  return useRegistrationStore();
};

describe('registration store', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    Object.values(api).forEach((fn) => fn.mockReset());
    runtime.authenticated = true;
    runtime.volunteerSession = null;
  });

  it('adds a tournament player and lets the server link the platform identity', async () => {
    api.POST.mockResolvedValueOnce(apiOk(apiPlayer(), 201));
    const store = await loadStore();

    const id = await store.addPlayer('t1', getBasePlayer(), 'gp-chosen');

    expect(id).toBe('tp-1');
    const [path, options] = api.POST.mock.calls[0] as [string, { body: Record<string, unknown> }];
    expect(path).toBe('/tournaments/{tournamentId}/players');
    expect(options.body).toEqual({
      firstName: 'Aanya',
      lastName: 'Khan',
      email: 'aanya@example.com',
      phone: '555-1000',
      skillLevel: 6,
      globalPlayerId: 'gp-chosen',
    });
    expect(store.players.map((p) => p.id)).toEqual(['tp-1']);
  });

  it('allows a player without an email', async () => {
    api.POST.mockResolvedValueOnce(apiOk(apiPlayer({ email: null }), 201));
    const store = await loadStore();

    await store.addPlayer('t1', { ...getBasePlayer(), email: '' });

    const [, options] = api.POST.mock.calls[0] as [string, { body: Record<string, unknown> }];
    expect(options.body.email).toBeUndefined();
  });

  it('approves through the approve command instead of writing a status', async () => {
    api.POST.mockResolvedValueOnce(apiOk(apiRegistration({ status: 'approved', approvedBy: 'user-1' })));
    const store = await loadStore();

    await store.approveRegistration('t1', 'reg-1');

    expect(api.POST).toHaveBeenCalledWith(
      '/tournaments/{tournamentId}/registrations/{registrationId}/approve',
      expect.objectContaining({ params: expect.objectContaining({ path: { tournamentId: 't1', registrationId: 'reg-1' } }) }),
    );
    expect(store.registrations[0]).toMatchObject({ id: 'reg-1', status: 'approved', approvedBy: 'user-1' });
  });

  it('checks in one doubles participant with the staff token', async () => {
    api.PUT.mockResolvedValueOnce(apiOk(apiRegistration({ status: 'approved', participantPresence: { p1: true } })));
    const store = await loadStore();

    await store.checkInRegistration('t1', 'reg-1', 'p1');

    const [path, options] = api.PUT.mock.calls[0] as [string, { body: unknown; headers?: unknown }];
    expect(path).toBe('/tournaments/{tournamentId}/registrations/{registrationId}/check-in');
    expect(options.body).toEqual({ participantIds: ['p1'] });
    expect(options.headers).toBeUndefined();
  });

  it('sends check-in mutations with the volunteer session token when no staff user is signed in', async () => {
    runtime.authenticated = false;
    runtime.volunteerSession = {
      tournamentId: 't1',
      role: 'checkin',
      sessionToken: 'volunteer-token',
      pinRevision: 1,
      expiresAtMs: Date.now() + 60_000,
    };
    api.PUT.mockResolvedValueOnce(apiOk(apiRegistration({ status: 'checked_in', isCheckedIn: true })));
    api.DELETE.mockResolvedValueOnce(apiOk(apiRegistration({ status: 'approved' })));
    const store = await loadStore();

    await store.checkInRegistration('t1', 'reg-1');
    await store.undoCheckInRegistration('t1', 'reg-1');

    expect((api.PUT.mock.calls[0][1] as { headers: unknown }).headers).toEqual({ Authorization: 'Bearer volunteer-token' });
    expect((api.DELETE.mock.calls[0][1] as { headers: unknown }).headers).toEqual({ Authorization: 'Bearer volunteer-token' });
  });

  it('does not list registrations in volunteer mode (the kiosk search covers lookups)', async () => {
    runtime.authenticated = false;
    runtime.volunteerSession = {
      tournamentId: 't1',
      role: 'checkin',
      sessionToken: 'volunteer-token',
      pinRevision: 1,
      expiresAtMs: Date.now() + 60_000,
    };
    const store = await loadStore();

    await store.fetchRegistrations('t1');

    expect(api.GET).not.toHaveBeenCalled();
    expect(store.registrations).toEqual([]);
  });

  it('searches the kiosk projection in volunteer mode and keeps the row shape across a check-in', async () => {
    runtime.authenticated = false;
    runtime.volunteerSession = {
      tournamentId: 't1',
      role: 'checkin',
      sessionToken: 'volunteer-token',
      pinRevision: 1,
      expiresAtMs: Date.now() + 60_000,
    };
    api.GET.mockResolvedValueOnce(apiOk({
      items: [{
        registrationId: 'reg-1',
        categoryName: "Men's Singles",
        displayName: 'Robert A.',
        participants: [{ participantKey: 'player', displayName: 'Robert A.', present: false }],
        checkedIn: false,
      }],
    }));
    api.PUT.mockResolvedValueOnce(apiOk(apiRegistration({ status: 'checked_in', isCheckedIn: true, playerId: 'tp-9' })));
    const store = await loadStore();

    await store.searchCheckInCandidates('t1', 'Rob', [{ id: 'cat-1', name: "Men's Singles" }]);

    expect(api.GET.mock.calls[0][0]).toBe('/tournaments/{tournamentId}/kiosk/check-in-candidates');
    expect((api.GET.mock.calls[0][1] as { headers: unknown }).headers).toEqual({ Authorization: 'Bearer volunteer-token' });
    expect(store.registrations[0]).toMatchObject({
      id: 'reg-1',
      categoryId: 'cat-1',
      playerId: 'reg-1',
      teamName: 'Robert A.',
      status: 'approved',
    });

    await store.checkInRegistration('t1', 'reg-1');

    expect(store.registrations[0]).toMatchObject({ id: 'reg-1', playerId: 'reg-1', teamName: 'Robert A.', status: 'checked_in' });
  });

  it('reads the volunteer desk counter from the kiosk search, with no query and no names (item 26)', async () => {
    runtime.authenticated = false;
    runtime.volunteerSession = {
      tournamentId: 't1',
      role: 'checkin',
      sessionToken: 'volunteer-token',
      pinRevision: 1,
      expiresAtMs: Date.now() + 60_000,
    };
    api.GET.mockResolvedValueOnce(apiOk({ items: [], checkInSummary: { checkedInPlayers: 9, totalPlayers: 17 } }));
    api.GET.mockResolvedValueOnce(apiOk({ items: [], checkInSummary: { checkedInPlayers: 10, totalPlayers: 17 } }));
    const store = await loadStore();

    await store.fetchCheckInSummary('t1');

    expect(api.GET).toHaveBeenCalledWith('/tournaments/{tournamentId}/kiosk/check-in-candidates', {
      params: { path: { tournamentId: 't1' } },
      headers: { Authorization: 'Bearer volunteer-token' },
    });
    expect(store.checkInSummary).toEqual({ checkedInPlayers: 9, totalPlayers: 17 });

    // Every search carries the counter too.
    await store.searchCheckInCandidates('t1', 'Rob', []);
    expect(store.checkInSummary).toEqual({ checkedInPlayers: 10, totalPlayers: 17 });
    store.unsubscribeAll();
    expect(store.checkInSummary).toBeNull();
  });

  it('claims the player bib on the server and shows it on the player registrations', async () => {
    api.POST.mockResolvedValueOnce(apiOk({ playerId: 'p1', personId: 'gp1', bib: 42, created: true }));
    const store = await loadStore();
    store.registrations.splice(0, store.registrations.length, mapRegistration(apiRegistration() as Parameters<typeof mapRegistration>[0]));

    expect(await store.claimPlayerBib('t1', 'p1', 40)).toBe(42);

    expect(api.POST).toHaveBeenCalledWith('/tournaments/{tournamentId}/players/{playerId}/bib', {
      params: { path: { tournamentId: 't1', playerId: 'p1' }, header: { 'Idempotency-Key': expect.any(String) } },
      body: { from: 40 },
      headers: undefined,
    });
    expect(store.registrations[0].bibNumber).toBe(42);
  });

  it('groups seed updates per category', async () => {
    api.GET.mockResolvedValueOnce(apiOk({
      items: [
        apiRegistration({ id: 'r1', categoryId: 'a' }),
        apiRegistration({ id: 'r2', categoryId: 'b' }),
        apiRegistration({ id: 'r3', categoryId: 'a' }),
      ],
      nextCursor: null,
    }));
    api.PUT.mockResolvedValue(apiOk({ items: [] }));
    const store = await loadStore();
    await store.fetchRegistrations('t1');

    await store.batchUpdateSeeds('t1', [
      { registrationId: 'r1', seed: 1 },
      { registrationId: 'r2', seed: 1 },
      { registrationId: 'r3', seed: null },
    ]);

    expect(api.PUT).toHaveBeenCalledTimes(2);
    const bodies = api.PUT.mock.calls.map((c) => [(c[1] as { params: { path: { categoryId: string } } }).params.path.categoryId, (c[1] as { body: unknown }).body]);
    expect(bodies).toEqual([
      ['a', { seeds: [{ registrationId: 'r1', seed: 1 }, { registrationId: 'r3', seed: null }] }],
      ['b', { seeds: [{ registrationId: 'r2', seed: 1 }] }],
    ]);
    expect(store.registrations.find((r) => r.id === 'r1')?.seed).toBe(1);
  });
});
