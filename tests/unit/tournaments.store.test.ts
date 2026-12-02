import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import type { Tournament } from '@/types';
import { apiOk } from '../setup/mockApi';

const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), PUT: vi.fn(), PATCH: vi.fn(), DELETE: vi.fn() }));
const runtime = vi.hoisted(() => ({ currentOrgId: 'org-1' as string | null }));

vi.mock('@/services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/api')>()),
  api,
}));

vi.mock('@/composables/useMatchScheduler', () => ({
  useMatchScheduler: () => ({}),
}));

vi.mock('@/composables/useBracketGenerator', () => ({
  useBracketGenerator: () => ({}),
}));

vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({
    currentUser: { id: 'user-1', role: 'admin', activeOrgId: null },
    orgMemberships: [],
    isSuperAdmin: false,
    canManageTournament: () => true,
  }),
}));

vi.mock('@/stores/organizations', () => ({
  useOrganizationsStore: () => ({
    currentOrg: runtime.currentOrgId ? { id: runtime.currentOrgId } : null,
  }),
}));

const getBasePayload = (): Omit<Tournament, 'id' | 'createdAt' | 'updatedAt'> => ({
  name: 'Spring Open',
  sport: 'badminton',
  format: 'single_elimination',
  status: 'draft',
  startDate: new Date('2026-03-15T09:00:00.000Z'),
  endDate: new Date('2026-03-16T17:00:00.000Z'),
  settings: {
    minRestTimeMinutes: 15,
    matchDurationMinutes: 30,
    allowSelfRegistration: true,
    requireApproval: true,
    gamesPerMatch: 3,
    pointsToWin: 21,
    mustWinBy: 2,
    maxPoints: 30,
    rankingPresetDefault: 'courtmaster_default',
    progressionModeDefault: 'carry_forward',
  },
  createdBy: 'user-1',
});

const apiTournament = (overrides: Record<string, unknown> = {}) => ({
  id: 't-1',
  orgId: 'org-1',
  name: 'Spring Open',
  sport: 'badminton',
  format: 'single_elimination',
  status: 'draft',
  state: 'DRAFT',
  startDate: '2026-03-15T09:00:00.000Z',
  endDate: '2026-03-16T17:00:00.000Z',
  settings: getBasePayload().settings,
  createdBy: 'user-1',
  createdAt: '2026-03-01T00:00:00.000Z',
  updatedAt: '2026-03-02T00:00:00.000Z',
  ...overrides,
});

describe('tournaments store - createTournament', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    Object.values(api).forEach((fn) => fn.mockReset());
    runtime.currentOrgId = 'org-1';
  });

  it('creates the tournament in the current org with an idempotency key and ISO dates', async () => {
    api.POST.mockResolvedValueOnce(apiOk(apiTournament(), 201));
    const { useTournamentStore } = await import('@/stores/tournaments');
    const store = useTournamentStore();

    const id = await store.createTournament({ ...getBasePayload(), organizerIds: ['someone-else'] });

    expect(id).toBe('t-1');
    const [path, options] = api.POST.mock.calls[0] as [string, { body: Record<string, unknown>; params: { header: Record<string, string> } }];
    expect(path).toBe('/tournaments');
    expect(options.params.header['Idempotency-Key']).toBeTruthy();
    expect(options.body).toMatchObject({
      name: 'Spring Open',
      orgId: 'org-1',
      startDate: '2026-03-15T09:00:00.000Z',
      settings: expect.objectContaining({ rankingPresetDefault: 'courtmaster_default' }),
    });
    // The creator becomes owner on the server; the client never sends organizerIds or createdBy.
    expect(options.body).not.toHaveProperty('organizerIds');
    expect(options.body).not.toHaveProperty('createdBy');
    expect(store.tournaments.map((t) => t.id)).toEqual(['t-1']);
  });

  it('refuses to create a tournament without an organization', async () => {
    runtime.currentOrgId = null;
    const { useTournamentStore } = await import('@/stores/tournaments');
    const store = useTournamentStore();

    await expect(store.createTournament(getBasePayload())).rejects.toThrow(/organization/i);
    expect(api.POST).not.toHaveBeenCalled();
  });
});

describe('tournaments store - updateTournament', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    Object.values(api).forEach((fn) => fn.mockReset());
  });

  it('routes profile, settings and state changes to their resources', async () => {
    const { useTournamentStore } = await import('@/stores/tournaments');
    const store = useTournamentStore();
    const existing: Tournament = {
      id: 't-1',
      ...getBasePayload(),
      state: 'DRAFT',
      organizerIds: ['user-1'],
      createdAt: new Date('2026-03-01T00:00:00.000Z'),
      updatedAt: new Date('2026-03-02T00:00:00.000Z'),
    };
    store.currentTournament = existing;
    store.tournaments = [existing];

    api.PATCH
      .mockResolvedValueOnce(apiOk(apiTournament({ name: 'Updated', location: 'Hall B' })))
      .mockResolvedValueOnce(apiOk({ ...getBasePayload().settings, matchDurationMinutes: 40 }));
    api.POST.mockResolvedValueOnce(apiOk(apiTournament({
      name: 'Updated',
      location: 'Hall B',
      state: 'REG_OPEN',
      status: 'registration',
      settings: { ...getBasePayload().settings, matchDurationMinutes: 40 },
    })));

    await store.updateTournament('t-1', {
      name: 'Updated',
      location: 'Hall B',
      settings: { ...getBasePayload().settings, matchDurationMinutes: 40 },
      state: 'REG_OPEN',
      status: 'registration',
    });

    expect(api.PATCH.mock.calls[0][0]).toBe('/tournaments/{tournamentId}');
    expect((api.PATCH.mock.calls[0][1] as { body: unknown }).body).toEqual({ name: 'Updated', location: 'Hall B' });
    expect(api.PATCH.mock.calls[1][0]).toBe('/tournaments/{tournamentId}/settings');
    expect(api.POST.mock.calls[0][0]).toBe('/tournaments/{tournamentId}/state-transitions');
    expect((api.POST.mock.calls[0][1] as { body: unknown }).body).toEqual({ to: 'REG_OPEN', status: 'registration', unlock: false });

    expect(store.currentTournament).toMatchObject({
      name: 'Updated',
      location: 'Hall B',
      state: 'REG_OPEN',
      organizerIds: ['user-1'],
    });
    expect(store.currentTournament?.settings.matchDurationMinutes).toBe(40);
  });

  it('marks a backward state change as an unlock', async () => {
    const { useTournamentStore } = await import('@/stores/tournaments');
    const store = useTournamentStore();
    store.currentTournament = { id: 't-1', ...getBasePayload(), state: 'BRACKET_LOCKED', createdAt: new Date(), updatedAt: new Date() };
    api.POST.mockResolvedValueOnce(apiOk(apiTournament({ state: 'BRACKET_GENERATED' })));

    await store.updateTournament('t-1', { state: 'BRACKET_GENERATED' });

    expect((api.POST.mock.calls[0][1] as { body: { unlock: boolean } }).body.unlock).toBe(true);
  });
});

describe('tournaments store - courts at an org venue (spec 03)', () => {
  const venueCourt = (over: Record<string, unknown> = {}) => ({
    id: 'c-1', venueId: 'v-1', name: 'Court 1', number: 1, status: 'available', createdAt: '2026-03-01T00:00:00.000Z', updatedAt: '2026-03-01T00:00:00.000Z', ...over,
  });

  beforeEach(() => {
    setActivePinia(createPinia());
    Object.values(api).forEach((fn) => fn.mockReset());
  });

  const storeAt = async (venueId: string) => {
    const { useTournamentStore } = await import('@/stores/tournaments');
    const store = useTournamentStore();
    store.currentTournament = { ...getBasePayload(), id: 't-1', orgId: 'org-1', venueId, createdAt: new Date(), updatedAt: new Date() };
    return store;
  };

  it('adds, renames and removes courts through the org venue, keeping them as the tournament sees them', async () => {
    const store = await storeAt('v-1');
    api.POST.mockResolvedValue(apiOk(venueCourt(), 201));
    api.PATCH.mockResolvedValue(apiOk(venueCourt({ name: 'Centre' })));
    api.DELETE.mockResolvedValue(apiOk(undefined, 204));

    await store.addCourt('t-1', { name: 'Court 1', number: 1, status: 'available' });
    expect(api.POST.mock.calls[0][0]).toBe('/orgs/{orgId}/venues/{venueId}/courts');
    expect((api.POST.mock.calls[0][1] as { params: { path: unknown } }).params.path).toEqual({ orgId: 'org-1', venueId: 'v-1' });
    expect(store.courts).toEqual([expect.objectContaining({ id: 'c-1', tournamentId: 't-1', name: 'Court 1' })]);

    await store.updateCourt('t-1', 'c-1', { name: 'Centre' });
    expect(api.PATCH.mock.calls[0][0]).toBe('/orgs/{orgId}/venues/{venueId}/courts/{courtId}');
    expect(store.courts[0]).toMatchObject({ name: 'Centre', tournamentId: 't-1' });

    await store.deleteCourt('t-1', 'c-1');
    expect(api.DELETE.mock.calls[0][0]).toBe('/orgs/{orgId}/venues/{venueId}/courts/{courtId}');
    expect(store.courts).toEqual([]);
  });

  it('keeps the tournament routes for a tournament on its own courts', async () => {
    const store = await storeAt('t-1');
    api.POST.mockResolvedValue(apiOk({ ...venueCourt(), tournamentId: 't-1' }, 201));
    await store.addCourt('t-1', { name: 'Court 1', number: 1, status: 'available' });
    expect(api.POST.mock.calls[0][0]).toBe('/tournaments/{tournamentId}/courts');
  });
});
