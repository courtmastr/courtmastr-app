// C-10: the service worker's `scorer-match` rule answers from its cache when the network is slower than 3 s and marks
// such answers with `x-cm-from-cache: 1`. The match store records that the copy may be stale; the scoring store
// re-reads it past the cache (`cache: 'no-store'`) before the first tap or command while online, and always after a
// 412. Offline, or when that re-read fails, scoring goes on with the held copy and taps queue as before.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

interface Call {
  path: string;
  init: {
    params: { path: Record<string, string>; header?: Record<string, string> };
    body?: Record<string, unknown>;
    cache?: string;
    signal?: AbortSignal;
  };
}

interface Answer {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
  networkError?: boolean;
  /** Never answers; rejects like fetch when the request's signal aborts. */
  hang?: boolean;
}

const api = vi.hoisted(() => ({
  calls: [] as Call[],
  handlers: new Map<string, (call: Call) => Answer>(),
  showToast: vi.fn(),
  volunteer: { tokenFor: (): string | null => null, isVolunteerDevice: false, currentSession: null as { tournamentId: string } | null },
}));

const respond = async (method: string, path: string, init: Call['init']): Promise<unknown> => {
  const entry = { path: `${method} ${path}`, init };
  api.calls.push(entry);
  const handler = api.handlers.get(entry.path);
  const answer = handler ? handler(entry) : { status: 404, body: { status: 404, code: 'NOT_FOUND', title: 'Not found' } };
  if (answer.networkError) throw new TypeError('Failed to fetch');
  if (answer.hang) {
    return new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')));
    });
  }
  const ok = answer.status >= 200 && answer.status < 300;
  return { data: ok ? answer.body : undefined, error: ok ? undefined : answer.body, response: { ok, status: answer.status, headers: new Headers(answer.headers ?? {}) } };
};

vi.mock('@/services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/api')>()),
  api: {
    GET: (path: string, init: Call['init']) => respond('GET', path, init),
    POST: (path: string, init: Call['init']) => respond('POST', path, init),
    PUT: (path: string, init: Call['init']) => respond('PUT', path, init),
  },
}));

vi.mock('@/services/realtime', () => ({
  getRealtimeClient: () => ({ noteVersion: vi.fn(), subscribe: vi.fn(() => () => undefined) }),
  tournamentChannel: (id: string) => `tournament/${id}`,
  matchChannel: (t: string, m: string) => `match/${t}/${m}`,
}));

vi.mock('@/stores/notifications', () => ({
  useNotificationStore: () => ({ showToast: api.showToast }),
}));

vi.mock('@/stores/volunteerAccess', () => ({
  useVolunteerAccessStore: () => api.volunteer,
}));

const MATCH_GET = 'GET /tournaments/{tournamentId}/matches/{matchId}';
const POINTS = 'POST /tournaments/{tournamentId}/matches/{matchId}/points';
const FROM_CACHE = { 'x-cm-from-cache': '1' };

const apiMatch = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'm1',
  tournamentId: 't1',
  categoryId: 'c1',
  round: 1,
  matchNumber: 1,
  participant1Id: 'r1',
  participant2Id: 'r2',
  status: 'in_progress',
  scores: [{ gameNumber: 1, score1: 3, score2: 2, isComplete: false }],
  version: 4,
  lastSeq: 5,
  createdAt: '2026-11-01T09:00:00.000Z',
  updatedAt: '2026-11-01T09:10:00.000Z',
  ...overrides,
});

// The stale copy the service worker holds, and the server's current state.
const cachedCopy = (): Record<string, unknown> => apiMatch({ version: 4, lastSeq: 5 });
const serverCopy = (): Record<string, unknown> => apiMatch({ version: 8, lastSeq: 9, scores: [{ gameNumber: 1, score1: 7, score2: 6, isComplete: false }] });

/** GET answers: from the SW cache (marked) unless the request bypasses it; `fresh` decides what a bypassing read gets. */
const serveMatchReads = (fresh: () => Answer): void => {
  api.handlers.set(MATCH_GET, (call) => (call.init.cache === 'no-store' ? fresh() : { status: 200, body: cachedCopy(), headers: FROM_CACHE }));
};

const matchReads = (): Call[] => api.calls.filter((c) => c.path === MATCH_GET);

const setup = async () => {
  const { useMatchStore } = await import('@/stores/matches');
  const { useScoringStore } = await import('@/stores/scoring');
  const matchStore = useMatchStore();
  // The scorer page loads the match (ScoringInterfaceView -> fetchMatch); on slow Wi-Fi the SW answers from its cache.
  await matchStore.fetchMatch('t1', 'm1');
  return { matchStore, scoringStore: useScoringStore() };
};

describe('scorer match served from the service-worker cache (C-10)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    api.calls = [];
    api.handlers.clear();
    api.showToast.mockReset();
    api.volunteer = { tokenFor: () => null, isVolunteerDevice: false, currentSession: null };
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('records that a match read was answered from the SW cache, and clears it on a network answer', async () => {
    serveMatchReads(() => ({ status: 200, body: serverCopy() }));
    const { matchStore } = await setup();

    expect(matchStore.isServedFromCache('m1')).toBe(true);
    expect(matchReads()[0].init.cache).toBeUndefined();

    await matchStore.fetchMatch('t1', 'm1', undefined, undefined, { fresh: true });

    expect(matchReads()[1].init.cache).toBe('no-store');
    expect(matchStore.isServedFromCache('m1')).toBe(false);
    expect(matchStore.serverMatch('m1')?.version).toBe(8);
  });

  it('re-reads a cache-served match past the cache before the first tap, and numbers the tap from the fresh lastSeq', async () => {
    serveMatchReads(() => ({ status: 200, body: serverCopy() }));
    api.handlers.set(POINTS, () => ({ status: 200, body: { match: apiMatch({ version: 9, lastSeq: 10 }) } }));
    const { scoringStore } = await setup();

    await scoringStore.updateScore('t1', 'm1', 'participant1');
    await vi.waitFor(() => expect(api.calls.filter((c) => c.path === POINTS)).toHaveLength(1));

    const order = api.calls.map((c) => (c.path === MATCH_GET ? `GET:${c.init.cache ?? 'default'}` : c.path));
    expect(order).toEqual(['GET:default', 'GET:no-store', POINTS]);
    expect(api.calls.find((c) => c.path === POINTS)?.init.body?.seq).toBe(10);
  });

  it('does not re-read before a tap when the held match came from the network', async () => {
    api.handlers.set(MATCH_GET, () => ({ status: 200, body: cachedCopy() }));
    api.handlers.set(POINTS, (call) => ({ status: 200, body: { match: apiMatch({ lastSeq: call.init.body?.seq, version: 5 }) } }));
    const { scoringStore } = await setup();

    await scoringStore.updateScore('t1', 'm1', 'participant1');
    await vi.waitFor(() => expect(scoringStore.pendingCount('m1')).toBe(0));

    expect(matchReads()).toHaveLength(1);
    expect(api.calls.find((c) => c.path === POINTS)?.init.body?.seq).toBe(6);
  });

  it('re-reads past the cache after a 412 and retries with the server version', async () => {
    // The held copy is from the network, so only the 412 triggers the re-read.
    let reads = 0;
    api.handlers.set(MATCH_GET, (call) => {
      reads += 1;
      if (reads === 1) return { status: 200, body: cachedCopy() };
      return call.init.cache === 'no-store' ? { status: 200, body: serverCopy() } : { status: 200, body: cachedCopy(), headers: FROM_CACHE };
    });
    let attempts = 0;
    api.handlers.set('POST /tournaments/{tournamentId}/matches/{matchId}/games/complete', () => {
      attempts += 1;
      return attempts === 1
        ? { status: 412, body: { status: 412, code: 'PRECONDITION_FAILED', title: 'Precondition failed' } }
        : { status: 200, body: { match: apiMatch({ version: 9 }) } };
    });
    const { scoringStore } = await setup();

    await scoringStore.completeCurrentGame('t1', 'm1');

    expect(matchReads()[1].init.cache).toBe('no-store');
    const completes = api.calls.filter((c) => c.path.endsWith('/games/complete'));
    expect(completes.map((c) => c.init.params.header?.['If-Match'])).toEqual(['"4"', '"8"']);
  });

  it('offline: queues the tap against the cached copy without trying a fresh read', async () => {
    serveMatchReads(() => ({ status: 0, body: null, networkError: true }));
    api.handlers.set(POINTS, () => ({ status: 0, body: null, networkError: true }));
    const { scoringStore } = await setup();
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);

    await scoringStore.updateScore('t1', 'm1', 'participant1');

    expect(matchReads().filter((c) => c.init.cache === 'no-store')).toHaveLength(0);
    expect(scoringStore.pendingCount('m1')).toBe(1);
  });

  it('a failed fresh read does not block the tap: it queues against the cached copy, quietly, and is not retried per tap', async () => {
    serveMatchReads(() => ({ status: 0, body: null, networkError: true }));
    api.handlers.set(POINTS, () => ({ status: 0, body: null, networkError: true }));
    const { scoringStore } = await setup();

    await scoringStore.updateScore('t1', 'm1', 'participant1');
    await scoringStore.updateScore('t1', 'm1', 'participant2');

    expect(matchReads().filter((c) => c.init.cache === 'no-store')).toHaveLength(1);
    expect(scoringStore.pendingCount('m1')).toBe(2);
    expect(api.showToast).not.toHaveBeenCalledWith('error', expect.stringContaining('Failed to load match'));
    const points = api.calls.filter((c) => c.path === POINTS);
    expect(points[0]?.init.body?.seq).toBe(6);
  });

  it('a fresh read that hangs on a slow network gives up after 5 s and the tap still queues', async () => {
    serveMatchReads(() => ({ status: 0, body: null, hang: true }));
    api.handlers.set(POINTS, () => ({ status: 0, body: null, networkError: true }));
    const { scoringStore } = await setup();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const tap = scoringStore.updateScore('t1', 'm1', 'participant1');
      await vi.advanceTimersByTimeAsync(5000);
      await tap;
    } finally {
      vi.useRealTimers();
    }

    expect(matchReads().filter((c) => c.init.cache === 'no-store')).toHaveLength(1);
    expect(scoringStore.pendingCount('m1')).toBe(1);
  });
});
