import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import type { Category, Court } from '@/types';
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
    currentUser: { id: 'user-1', role: 'admin' },
  }),
}));

vi.mock('@/stores/audit', () => ({
  useAuditStore: () => ({
    logTournamentCreated: vi.fn(),
    logTournamentDeleted: vi.fn(),
    logTournamentStatusChanged: vi.fn(),
    logCategoryCreated: vi.fn(),
    logCategoryDeleted: vi.fn(),
    logCategoryUpdated: vi.fn(),
    logCourtCreated: vi.fn(),
    logCourtUpdated: vi.fn(),
    logCourtDeleted: vi.fn(),
    logMatchUpdated: vi.fn(),
  }),
}));

const getCategory = (): Category => ({
  id: 'cat1',
  tournamentId: 't1',
  name: "Men's Singles",
  type: 'singles',
  gender: 'men',
  ageGroup: 'open',
  format: 'single_elimination',
  status: 'setup',
  seedingEnabled: true,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-01T00:00:00.000Z'),
});

const getCourt = (id: string, status: Court['status'], name: string, number: number): Court => ({
  id,
  tournamentId: 't1',
  name,
  number,
  status,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-01T00:00:00.000Z'),
});

const apiCourt = (id: string, status: Court['status']): Record<string, unknown> => ({
  id,
  tournamentId: 't1',
  name: id === 'court-1' ? 'Court 1' : 'Court 2',
  number: id === 'court-1' ? 1 : 2,
  status,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});

describe('court management integration (store)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    Object.values(api).forEach((fn) => fn.mockReset());
  });

  it('puts a court into maintenance through the API and restores it', async () => {
    const { useTournamentStore } = await import('@/stores/tournaments');
    const store = useTournamentStore();
    store.categories = [getCategory()];
    store.courts = [
      getCourt('court-1', 'available', 'Court 1', 1),
      getCourt('court-2', 'available', 'Court 2', 2),
    ];

    api.PUT.mockResolvedValueOnce(apiOk(apiCourt('court-1', 'maintenance')));
    const result = await store.setCourtMaintenance('t1', 'court-1', 'wet floor');

    // The server requeues any match on the court; the client no longer reassigns matches itself.
    expect(result.reassignedMatches).toEqual([]);
    expect(api.PUT).toHaveBeenCalledWith('/tournaments/{tournamentId}/courts/{courtId}/maintenance', {
      params: { path: { tournamentId: 't1', courtId: 'court-1' } },
      body: { reason: 'wet floor' },
    });
    expect(store.courts.find((c) => c.id === 'court-1')?.status).toBe('maintenance');

    api.DELETE.mockResolvedValueOnce(apiOk(apiCourt('court-1', 'available')));
    await store.restoreCourtFromMaintenance('t1', 'court-1');
    expect(api.DELETE).toHaveBeenCalledWith('/tournaments/{tournamentId}/courts/{courtId}/maintenance', {
      params: { path: { tournamentId: 't1', courtId: 'court-1' } },
    });
    expect(store.courts.find((c) => c.id === 'court-1')?.status).toBe('available');
  });
});
