import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import type { Category, Court } from '@/types';
import { apiOk } from '../setup/mockApi';

const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), PUT: vi.fn(), PATCH: vi.fn(), DELETE: vi.fn() }));

vi.mock('@/services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/api')>()),
  api,
}));

const mockDeps = vi.hoisted(() => {
  const query = vi.fn();
  const collection = vi.fn();
  const where = vi.fn();
  const getDocs = vi.fn();
  const updateDoc = vi.fn();
  const doc = vi.fn();
  const serverTimestamp = vi.fn();

  return {
    query,
    collection,
    where,
    getDocs,
    updateDoc,
    doc,
    serverTimestamp,
  };
});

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

vi.mock('@/services/firebase', () => ({
  db: { __name: 'mock-db' },
  functions: {},
  collection: mockDeps.collection,
  doc: mockDeps.doc,
  getDoc: vi.fn(),
  getDocs: mockDeps.getDocs,
  addDoc: vi.fn(),
  setDoc: vi.fn(),
  updateDoc: mockDeps.updateDoc,
  deleteDoc: vi.fn(),
  writeBatch: vi.fn(),
  query: mockDeps.query,
  where: mockDeps.where,
  orderBy: vi.fn(),
  limit: vi.fn(),
  onSnapshot: vi.fn(),
  serverTimestamp: mockDeps.serverTimestamp,
  increment: vi.fn(),
  arrayUnion: vi.fn(),
  arrayRemove: vi.fn(),
  Timestamp: {
    fromDate: vi.fn(),
  },
  httpsCallable: vi.fn(),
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

const getCourt = (id: string, status: Court['status']): Court => ({
  id,
  tournamentId: 't1',
  name: `Court ${id}`,
  number: id === 'court-1' ? 1 : 2,
  status,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-01T00:00:00.000Z'),
});

describe('court management rules (store)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    Object.values(api).forEach((fn) => fn.mockReset());
  });

  it('puts a court into maintenance on the server, which moves its match back to the queue', async () => {
    api.PUT.mockResolvedValueOnce(apiOk({
      id: 'court-1',
      tournamentId: 't1',
      name: 'Court court-1',
      number: 1,
      status: 'maintenance',
      currentMatchId: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
    }));
    const { useTournamentStore } = await import('@/stores/tournaments');
    const store = useTournamentStore();
    store.categories = [getCategory()];
    store.courts = [getCourt('court-1', 'in_use'), getCourt('court-2', 'available')];

    const result = await store.setCourtMaintenance('t1', 'court-1', 'Net broken');

    expect(api.PUT).toHaveBeenCalledWith('/tournaments/{tournamentId}/courts/{courtId}/maintenance', {
      params: { path: { tournamentId: 't1', courtId: 'court-1' } },
      body: { reason: 'Net broken' },
    });
    expect(result.reassignedMatches).toEqual([]);
    expect(store.courts.find((c) => c.id === 'court-1')).toMatchObject({ status: 'maintenance', currentMatchId: undefined });
    expect(store.courts.find((c) => c.id === 'court-2')?.status).toBe('available');
  });

  it('restores a court from maintenance', async () => {
    api.DELETE.mockResolvedValueOnce(apiOk({
      id: 'court-1',
      tournamentId: 't1',
      name: 'Court court-1',
      number: 1,
      status: 'available',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
    }));
    const { useTournamentStore } = await import('@/stores/tournaments');
    const store = useTournamentStore();
    store.courts = [getCourt('court-1', 'maintenance')];

    await store.restoreCourtFromMaintenance('t1', 'court-1');

    expect(api.DELETE.mock.calls[0][0]).toBe('/tournaments/{tournamentId}/courts/{courtId}/maintenance');
    expect(store.courts[0].status).toBe('available');
  });
});
