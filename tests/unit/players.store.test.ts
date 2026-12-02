import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { apiOk, page } from '../setup/mockApi';

const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), PUT: vi.fn(), PATCH: vi.fn(), DELETE: vi.fn() }));
const auth = vi.hoisted(() => ({ isAuthenticated: true }));

vi.mock('@/services/api', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/services/api')>()), api }));
vi.mock('@/stores/auth', () => ({ useAuthStore: () => auth }));

import { usePlayersStore } from '@/stores/players';

describe('players store', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    Object.values(api).forEach((fn) => fn.mockReset());
    auth.isAuthenticated = true;
  });

  it('does not call the platform directory without a search term', async () => {
    const store = usePlayersStore();
    await store.fetchPlayers();
    expect(api.GET).not.toHaveBeenCalled();
    expect(store.players).toEqual([]);
  });

  it('searches the platform directory by name prefix when signed in', async () => {
    api.GET.mockResolvedValueOnce(apiOk(page([{ id: 'p2', firstName: 'Zoe', lastName: 'Young' }, { id: 'p1', firstName: 'Ann', lastName: 'Baker' }])));
    const store = usePlayersStore();
    await store.fetchPlayers('ba');
    expect(api.GET).toHaveBeenCalledWith('/players', { params: { query: { cursor: undefined, limit: 100, q: 'ba' } } });
    expect(store.players.map((p) => p.id)).toEqual(['p1', 'p2']);
  });

  it('lists an org roster from /orgs/{orgId}/players', async () => {
    api.GET.mockResolvedValueOnce(apiOk(page([{ id: 'p1', firstName: 'Ann', lastName: 'Baker' }])));
    const store = usePlayersStore();
    await store.fetchOrgPlayers('org-1');
    expect(api.GET).toHaveBeenCalledWith('/orgs/{orgId}/players', expect.objectContaining({ params: expect.objectContaining({ path: { orgId: 'org-1' } }) }));
    expect(store.players).toHaveLength(1);
  });

  it('carries entries from the roster and adds them up across orgs for a platform admin', async () => {
    api.GET.mockResolvedValueOnce(apiOk(page([{ id: 'p1', firstName: 'Ann', lastName: 'Baker', tournamentsEntered: 2 }])));
    api.GET.mockResolvedValueOnce(apiOk(page([{ id: 'p1', firstName: 'Ann', lastName: 'Baker', tournamentsEntered: 1 }, { id: 'p2', firstName: 'Bo', lastName: 'Cole', tournamentsEntered: 1 }])));
    const store = usePlayersStore();
    await store.fetchPlayersOfOrgs(['org-1', 'org-2']);
    expect(Object.fromEntries(store.players.map((p) => [p.id, p.stats?.overall.tournamentsPlayed]))).toEqual({ p1: 3, p2: 1 });
    expect(store.playerOrgIds.p1).toEqual(['org-1', 'org-2']);
  });
});
