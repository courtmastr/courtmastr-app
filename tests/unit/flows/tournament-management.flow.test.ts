import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import type { Category, Court, Tournament } from '@/types';
import { apiOk } from '@tests/setup/mockApi';

const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), PUT: vi.fn(), PATCH: vi.fn(), DELETE: vi.fn() }));

vi.mock('@/services/api', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/services/api')>()), api }));

vi.mock('@/composables/useMatchScheduler', () => ({
  useMatchScheduler: () => ({}),
}));

vi.mock('@/composables/useBracketGenerator', () => ({
  useBracketGenerator: () => ({}),
}));

vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({
    currentUser: { id: 'user-1', role: 'organizer', activeOrgId: 'org-1' },
    orgMemberships: [{ orgId: 'org-1', role: 'admin' }],
    isSuperAdmin: false,
    canManageTournament: () => true,
  }),
}));

vi.mock('@/stores/organizations', () => ({
  useOrganizationsStore: () => ({ currentOrg: null }),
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
  },
  createdBy: 'user-1',
});

const stamps = { createdAt: '2026-03-01T00:00:00.000Z', updatedAt: '2026-03-01T00:00:00.000Z' };

describe('tournament management integration (store writes)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    Object.values(api).forEach((fn) => fn.mockReset());
  });

  it('creates a tournament in the active org, then its categories and courts on tournament-scoped routes', async () => {
    const base = getBasePayload();
    api.POST
      .mockResolvedValueOnce(apiOk({
        ...base,
        id: 't-1',
        orgId: 'org-1',
        state: 'DRAFT',
        startDate: '2026-03-15T09:00:00.000Z',
        endDate: '2026-03-16T17:00:00.000Z',
        ...stamps,
      }, 201))
      .mockResolvedValueOnce(apiOk({
        id: 'cat-1',
        tournamentId: 't-1',
        name: "Men's Singles",
        type: 'singles',
        gender: 'men',
        ageGroup: 'open',
        format: 'single_elimination',
        seedingEnabled: true,
        status: 'setup',
        ...stamps,
      }, 201))
      .mockResolvedValueOnce(apiOk({ id: 'court-1', tournamentId: 't-1', name: 'Court 1', number: 1, status: 'available', ...stamps }, 201));

    const { useTournamentStore } = await import('@/stores/tournaments');
    const store = useTournamentStore();

    const tournamentId = await store.createTournament(base);
    expect(tournamentId).toBe('t-1');
    expect(api.POST).toHaveBeenNthCalledWith(1, '/tournaments', expect.objectContaining({
      params: { header: { 'Idempotency-Key': expect.any(String) } },
      body: expect.objectContaining({ orgId: 'org-1', name: 'Spring Open', startDate: '2026-03-15T09:00:00.000Z' }),
    }));

    const categoryInput: Omit<Category, 'id' | 'tournamentId' | 'createdAt' | 'updatedAt'> = {
      name: "Men's Singles",
      type: 'singles',
      gender: 'men',
      ageGroup: 'open',
      format: 'single_elimination',
      seedingEnabled: true,
      status: 'setup',
    };
    const categoryId = await store.addCategory(tournamentId, categoryInput);
    expect(categoryId).toBe('cat-1');

    const courtInput: Omit<Court, 'id' | 'tournamentId' | 'createdAt' | 'updatedAt'> = {
      name: 'Court 1',
      number: 1,
      status: 'available',
    };
    const courtId = await store.addCourt(tournamentId, courtInput);
    expect(courtId).toBe('court-1');

    expect(api.POST).toHaveBeenNthCalledWith(2, '/tournaments/{tournamentId}/categories', expect.objectContaining({
      params: expect.objectContaining({ path: { tournamentId: 't-1' } }),
      body: expect.objectContaining({ name: "Men's Singles", type: 'singles' }),
    }));
    expect(api.POST).toHaveBeenNthCalledWith(3, '/tournaments/{tournamentId}/courts', expect.objectContaining({
      params: expect.objectContaining({ path: { tournamentId: 't-1' } }),
      body: { name: 'Court 1', number: 1 },
    }));
  });
});
