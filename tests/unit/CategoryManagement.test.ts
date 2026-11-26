import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { apiOk } from '../setup/mockApi';

const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), PUT: vi.fn(), PATCH: vi.fn(), DELETE: vi.fn() }));

vi.mock('@/services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/api')>()),
  api,
}));
import type { Category } from '@/types';

const mockDeps = vi.hoisted(() => {
  const updateDoc = vi.fn();
  const doc = vi.fn();
  const serverTimestamp = vi.fn();

  return {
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
  collection: vi.fn(),
  doc: mockDeps.doc,
  getDoc: vi.fn(),
  getDocs: vi.fn(),
  addDoc: vi.fn(),
  setDoc: vi.fn(),
  updateDoc: mockDeps.updateDoc,
  deleteDoc: vi.fn(),
  writeBatch: vi.fn(),
  query: vi.fn(),
  where: vi.fn(),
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

const apiCategory = (overrides: Record<string, unknown> = {}) => ({
  ...getCategory(),
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
  ...overrides,
});

describe('Category management rules (store)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    Object.values(api).forEach((fn) => fn.mockReset());
  });

  it('closes check-in through the check-in window and keeps the server close time', async () => {
    api.PUT.mockResolvedValueOnce(apiOk(apiCategory({ checkInOpen: false, checkInClosedAt: '2026-01-02T00:00:00.000Z' })));
    const { useTournamentStore } = await import('@/stores/tournaments');
    const store = useTournamentStore();
    store.categories = [getCategory()];

    await store.toggleCategoryCheckin('t1', 'cat1', false);

    expect(api.PUT).toHaveBeenCalledWith('/tournaments/{tournamentId}/categories/{categoryId}/check-in-window', {
      params: { path: { tournamentId: 't1', categoryId: 'cat1' } },
      body: { open: false },
    });
    expect(store.categories[0].checkInOpen).toBe(false);
    expect(store.categories[0].checkInClosedAt).toBeInstanceOf(Date);
  });

  it('opens check-in without a close time', async () => {
    api.PUT.mockResolvedValueOnce(apiOk(apiCategory({ checkInOpen: true, checkInClosedAt: null })));
    const { useTournamentStore } = await import('@/stores/tournaments');
    const store = useTournamentStore();
    store.categories = [getCategory()];

    await store.toggleCategoryCheckin('t1', 'cat1', true);

    expect((api.PUT.mock.calls[0][1] as { body: unknown }).body).toEqual({ open: true });
    expect(store.categories[0].checkInOpen).toBe(true);
    expect(store.categories[0].checkInClosedAt).toBeNull();
  });
});
