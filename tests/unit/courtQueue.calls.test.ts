// Spec 02 section 4.1: Call to Court commands send the right verb, body, idempotency key and If-Match; a 412
// reloads the board and is reported, never retried silently.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { apiFail, apiOk } from '../setup/mockApi';

const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), PUT: vi.fn(), PATCH: vi.fn(), DELETE: vi.fn() }));
const deps = vi.hoisted(() => ({
  versions: new Map<string, number>(),
  applied: [] as string[],
  startMatch: vi.fn(),
  courts: [] as Array<{ id: string }>,
}));

vi.mock('@/services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/api')>()),
  api,
}));
vi.mock('@/stores/matchApiSupport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/matchApiSupport')>()),
  authHeadersFor: () => ({ 'x-test': '1' }),
}));
vi.mock('@/stores/matches', () => ({
  useMatchStore: () => ({
    serverMatch: (id: string) => (deps.versions.has(id) ? { id, version: deps.versions.get(id) } : undefined),
    applyServerMatch: (m: { id: string }) => deps.applied.push(m.id),
    fetchMatch: vi.fn(async (_t: string, id: string) => deps.versions.set(id, 9)),
  }),
}));
vi.mock('@/stores/tournaments', () => ({ useTournamentStore: () => ({ courts: deps.courts }) }));
vi.mock('@/stores/scoring', () => ({ useScoringStore: () => ({ startMatch: deps.startMatch }) }));

import { useCourtQueueStore, CourtChangedError, COURT_CHANGED_MESSAGE } from '@/stores/courtQueue';

const court = { id: 'c1', tournamentId: 't1', name: 'Court 1', number: 1, status: 'available', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z' };
const match = (id: string, version = 4) => ({ id, version, tournamentId: 't1', categoryId: 'cat', round: 1, matchNumber: 1, status: 'scheduled', scores: [] });
const board = { courts: [{ court, currentMatch: null, onDeckMatch: null, calledAt: null }], waiting: [{ match: match('m1', 4), blockers: [] }] };

describe('courtQueue Call to Court', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    for (const fn of Object.values(api)) fn.mockReset();
    deps.versions.clear();
    deps.applied.length = 0;
    deps.startMatch.mockReset().mockResolvedValue(undefined);
    api.GET.mockResolvedValue(apiOk(board));
  });

  it('loadBoard joins a load in flight', async () => {
    const store = useCourtQueueStore();
    const [a, b] = await Promise.all([store.loadBoard('t1'), store.loadBoard('t1')]);
    expect(a).toBe(b);
    expect(api.GET).toHaveBeenCalledTimes(1);
    expect(store.board?.waiting).toHaveLength(1);
  });

  it('a fresh load waits for the one in flight and reads again; fresh loads asked meanwhile share it', async () => {
    const store = useCourtQueueStore();
    let release: (v: unknown) => void = () => undefined;
    api.GET.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
    api.GET.mockResolvedValue(apiOk({ ...board, waiting: [] }));
    const first = store.loadBoard('t1');
    const fresh = store.loadBoard('t1', { fresh: true });
    const fresh2 = store.loadBoard('t1', { fresh: true });
    expect(api.GET).toHaveBeenCalledTimes(1);
    release(apiOk(board));
    await first;
    const [after] = await Promise.all([fresh, fresh2]);
    expect(api.GET).toHaveBeenCalledTimes(2); // one queued request serves both fresh loads
    expect(after?.waiting).toEqual([]);
    expect(store.board?.waiting).toEqual([]);
  });

  it('a call issued while a board load is in flight shows the board read after the write', async () => {
    const store = useCourtQueueStore();
    let release: (v: unknown) => void = () => undefined;
    api.GET.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
    api.GET.mockResolvedValue(apiOk({ ...board, waiting: [] }));
    void store.loadBoard('t1');
    deps.versions.set('m1', 4);
    api.POST.mockResolvedValue(apiOk({ match: match('m1', 5), court }));
    const done = store.callToCourt('t1', 'c1', 'm1');
    await Promise.resolve();
    release(apiOk(board));
    await done;
    expect(api.GET).toHaveBeenCalledTimes(2);
    expect(store.board?.waiting).toEqual([]);
  });

  it('loadBoard records an error and does not throw', async () => {
    api.GET.mockResolvedValue(apiFail(500));
    const store = useCourtQueueStore();
    await expect(store.loadBoard('t1')).resolves.toBeNull();
    expect(store.boardError).toBeTruthy();
  });

  it('call posts the match with If-Match from the board and a fresh idempotency key', async () => {
    const store = useCourtQueueStore();
    await store.loadBoard('t1');
    api.POST.mockResolvedValue(apiOk({ match: match('m1', 5), court }));
    await store.callToCourt('t1', 'c1', 'm1');
    const [path, init] = api.POST.mock.calls[0];
    expect(path).toBe('/tournaments/{tournamentId}/courts/{courtId}/call');
    expect(init.params.path).toEqual({ tournamentId: 't1', courtId: 'c1' });
    expect(init.params.header['If-Match']).toBe('"4"');
    expect(init.params.header['Idempotency-Key']).toEqual(expect.any(String));
    expect(init.body).toEqual({ matchId: 'm1' });
    expect(init.headers).toEqual({ 'x-test': '1' });
    expect(deps.applied).toContain('m1');
    expect(api.GET).toHaveBeenCalledTimes(2); // board reloaded after the call
  });

  it('an override sends its reason; replace uses PUT', async () => {
    const store = useCourtQueueStore();
    deps.versions.set('m2', 7);
    api.PUT.mockResolvedValue(apiOk({ match: match('m2', 8), court }));
    await store.replaceCall('t1', 'c1', 'm2', 'Coach asked');
    const [path, init] = api.PUT.mock.calls[0];
    expect(path).toBe('/tournaments/{tournamentId}/courts/{courtId}/call');
    expect(init.params.header['If-Match']).toBe('"7"');
    expect(init.body).toEqual({ matchId: 'm2', override: { reason: 'Coach asked' } });
  });

  it('undo deletes with the match id in the query', async () => {
    const store = useCourtQueueStore();
    deps.versions.set('m1', 6);
    api.DELETE.mockResolvedValue(apiOk({ match: match('m1', 7), court }));
    await store.undoCall('t1', 'c1', 'm1');
    const [path, init] = api.DELETE.mock.calls[0];
    expect(path).toBe('/tournaments/{tournamentId}/courts/{courtId}/call');
    expect(init.params.query).toEqual({ matchId: 'm1' });
    expect(init.params.header['If-Match']).toBe('"6"');
  });

  it('reads the match version when nothing holds it', async () => {
    const store = useCourtQueueStore();
    api.POST.mockResolvedValue(apiOk({ match: match('m9', 10), court }));
    await store.callToCourt('t1', 'c1', 'm9');
    expect(api.POST.mock.calls[0][1].params.header['If-Match']).toBe('"9"');
  });

  it('a 412 reloads the board and reports, with no retry', async () => {
    const store = useCourtQueueStore();
    deps.versions.set('m1', 4);
    api.POST.mockResolvedValue(apiFail(412));
    const err = await store.callToCourt('t1', 'c1', 'm1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CourtChangedError);
    expect((err as Error).message).toBe(COURT_CHANGED_MESSAGE);
    expect(api.POST).toHaveBeenCalledTimes(1);
    expect(api.GET).toHaveBeenCalledTimes(1);
  });

  it('a 409 passes through unchanged', async () => {
    const store = useCourtQueueStore();
    deps.versions.set('m1', 4);
    api.POST.mockResolvedValue(apiFail(409, { blockers: [{ code: 'PLAYER_BUSY', soft: false }] }));
    await expect(store.callToCourt('t1', 'c1', 'm1')).rejects.toMatchObject({ status: 409 });
  });

  it('startCalled starts on the called court and reloads the board', async () => {
    const store = useCourtQueueStore();
    await store.startCalled('t1', 'm1', 'c1');
    expect(deps.startMatch).toHaveBeenCalledWith('t1', 'm1', undefined, undefined, 'c1');
    expect(api.GET).toHaveBeenCalledTimes(1);
  });
});
