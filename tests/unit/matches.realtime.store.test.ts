// Match store (E8, ARCH-07): the list is fed by REST and the `tournament/{id}` realtime channel. Pushes are
// version-guarded, court pushes update the tournament store, and a resync after a reconnect is a delta fetch.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

interface Handlers {
  onEvents: (events: Array<Record<string, unknown>>) => void;
  onResync?: () => void;
}

const deps = vi.hoisted(() => ({
  listCalls: [] as Array<Record<string, unknown>>,
  listItems: [] as Array<Record<string, unknown>>,
  handlers: new Map<string, Handlers>(),
  courts: [] as Array<Record<string, unknown>>,
}));

vi.mock('@/services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/api')>()),
  api: {
    GET: async (_path: string, init: { params: { query: Record<string, unknown> } }) => {
      deps.listCalls.push(init.params.query);
      return { data: { items: deps.listItems, nextCursor: null }, error: undefined, response: { ok: true, status: 200 } };
    },
  },
}));

vi.mock('@/services/realtime', () => ({
  getRealtimeClient: () => ({
    noteVersion: vi.fn(),
    subscribe: (channel: string, handlers: Handlers) => {
      deps.handlers.set(channel, handlers);
      return () => deps.handlers.delete(channel);
    },
  }),
  tournamentChannel: (id: string) => `tournament/${id}`,
  matchChannel: (t: string, m: string) => `match/${t}/${m}`,
}));

vi.mock('@/stores/matchApiSupport', () => ({
  authHeadersFor: () => ({}),
  VolunteerSessionExpiredError: class extends Error {},
}));

vi.mock('@/stores/tournaments', () => ({
  useTournamentStore: () => ({ courts: deps.courts }),
}));

const apiMatch = (id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id,
  tournamentId: 't1',
  categoryId: 'c1',
  round: 1,
  matchNumber: Number(id.replace(/\D/g, '')) || 1,
  participant1Id: 'r1',
  participant2Id: 'r2',
  status: 'scheduled',
  scores: [],
  version: 1,
  createdAt: '2026-11-01T09:00:00.000Z',
  updatedAt: '2026-11-01T09:10:00.000Z',
  ...overrides,
});

const flush = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 0));
};

describe('match store realtime', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    deps.listCalls = [];
    deps.listItems = [apiMatch('m1'), apiMatch('m2')];
    deps.handlers.clear();
    deps.courts = [{ id: 'court-1', number: 1, status: 'available', currentMatchId: null }];
  });

  it('loads the list and applies newer pushes only', async () => {
    const { useMatchStore } = await import('@/stores/matches');
    const store = useMatchStore();
    store.subscribeAllMatches('t1');
    await flush();
    expect(store.matches.map((m) => m.id)).toEqual(['m1', 'm2']);

    const channel = deps.handlers.get('tournament/t1');
    channel?.onEvents([{ type: 'matchUpdated', matchId: 'm1', match: apiMatch('m1', { status: 'in_progress', version: 3 }) }]);
    expect(store.matches.find((m) => m.id === 'm1')?.status).toBe('in_progress');

    channel?.onEvents([{ type: 'matchUpdated', matchId: 'm1', match: apiMatch('m1', { status: 'ready', version: 2 }) }]);
    expect(store.matches.find((m) => m.id === 'm1')?.status).toBe('in_progress');

    channel?.onEvents([{ type: 'matchUpdated', matchId: 'm3', match: apiMatch('m3') }]);
    expect(store.matches.map((m) => m.id)).toEqual(['m1', 'm2', 'm3']);
  });

  it('applies court pushes from the tournament channel to the tournament store', async () => {
    const { useMatchStore } = await import('@/stores/matches');
    useMatchStore().subscribeAllMatches('t1');
    await flush();

    deps.handlers.get('tournament/t1')?.onEvents([
      {
        type: 'courtUpdated',
        courtId: 'court-1',
        court: {
          id: 'court-1',
          tournamentId: 't1',
          name: 'Court 1',
          number: 1,
          status: 'in_use',
          currentMatchId: 'm1',
          createdAt: '2026-11-01T09:00:00.000Z',
          updatedAt: '2026-11-01T09:10:00.000Z',
        },
      },
    ]);

    expect(deps.courts[0]).toMatchObject({ status: 'in_use', currentMatchId: 'm1' });
  });

  it('resyncs with a delta fetch after a reconnect', async () => {
    const { useMatchStore } = await import('@/stores/matches');
    const store = useMatchStore();
    store.subscribeAllMatches('t1');
    await flush();

    deps.listItems = [apiMatch('m2', { status: 'completed', version: 5, updatedAt: '2026-11-01T09:20:00.000Z' })];
    deps.handlers.get('tournament/t1')?.onResync?.();
    await flush();

    expect(deps.listCalls.at(-1)).toMatchObject({ updatedSince: '2026-11-01T09:09:55.000Z' });
    expect(store.matches.find((m) => m.id === 'm2')?.status).toBe('completed');
  });

  it('drops the channel on cleanup', async () => {
    const { useMatchStore } = await import('@/stores/matches');
    const store = useMatchStore();
    store.subscribeAllMatches('t1');
    await flush();
    store.cleanup();
    expect(deps.handlers.has('tournament/t1')).toBe(false);
    expect(store.matches).toEqual([]);
  });
});
