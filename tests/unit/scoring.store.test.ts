// Scoring store (E8): rally points go through the ScoreOutbox to POST /points (per-match seq, Idempotency-Key per
// tap); commands carry If-Match and retry once after a 412; every refusal is toasted (UI-01); a tap that is still
// being persisted ignores a second tap on the same button (UI-02).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

interface Call {
  path: string;
  init: { params: { path: Record<string, string>; header?: Record<string, string> }; body?: Record<string, unknown> };
}

const api = vi.hoisted(() => ({
  calls: [] as Call[],
  handlers: new Map<string, (call: Call) => { status: number; body: unknown }>(),
  showToast: vi.fn(),
  volunteer: { tokenFor: (): string | null => null, isVolunteerDevice: false, currentSession: null as { tournamentId: string } | null },
}));

const respond = async (method: string, path: string, init: Call['init']): Promise<unknown> => {
  const entry = { path: `${method} ${path}`, init };
  api.calls.push(entry);
  const handler = api.handlers.get(entry.path);
  const { status, body } = handler ? handler(entry) : { status: 404, body: { status: 404, code: 'NOT_FOUND', title: 'Not found' } };
  const ok = status >= 200 && status < 300;
  return { data: ok ? body : undefined, error: ok ? undefined : body, response: { ok, status } };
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

const problem = (status: number, code: string, extra: Record<string, unknown> = {}): { status: number; body: unknown } => ({
  status,
  body: { status, code, title: code, detail: `${code} detail`, ...extra },
});

const setup = async () => {
  const { useMatchStore } = await import('@/stores/matches');
  const { useScoringStore } = await import('@/stores/scoring');
  const matchStore = useMatchStore();
  // The scorer screen holds the match as the current match (fetchMatch / subscribeMatch do this).
  matchStore.currentMatch = matchStore.applyServerMatch(apiMatch() as never);
  return { matchStore, scoringStore: useScoringStore() };
};

describe('scoring store', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    api.calls = [];
    api.handlers.clear();
    api.showToast.mockReset();
    api.volunteer = { tokenFor: () => null, isVolunteerDevice: false, currentSession: null };
  });

  it('sends a tap as POST /points with seq = lastSeq + 1 and its own Idempotency-Key', async () => {
    api.handlers.set('POST /tournaments/{tournamentId}/matches/{matchId}/points', (call) => ({
      status: 200,
      body: { match: apiMatch({ lastSeq: call.init.body?.seq, version: 5, scores: [{ gameNumber: 1, score1: 4, score2: 2, isComplete: false }] }) },
    }));
    const { matchStore, scoringStore } = await setup();

    await scoringStore.updateScore('t1', 'm1', 'participant1');
    await vi.waitFor(() => expect(scoringStore.pendingCount('m1')).toBe(0));

    const points = api.calls.filter((c) => c.path.endsWith('/points'));
    expect(points).toHaveLength(1);
    expect(points[0].init.body).toEqual({ seq: 6, side: 'participant1', delta: 1, gameNumber: 1 });
    expect(points[0].init.params.header?.['Idempotency-Key']).toEqual(expect.any(String));
    expect(matchStore.findMatch('m1')?.scores[0].score1).toBe(4);
  });

  it('ignores a second tap on the same button while the first is being persisted (UI-02)', async () => {
    api.handlers.set('POST /tournaments/{tournamentId}/matches/{matchId}/points', () => ({ status: 200, body: { match: apiMatch({ lastSeq: 6, version: 5 }) } }));
    const { scoringStore } = await setup();

    await Promise.all([scoringStore.updateScore('t1', 'm1', 'participant2'), scoringStore.updateScore('t1', 'm1', 'participant2')]);
    await vi.waitFor(() => expect(scoringStore.pendingCount('m1')).toBe(0));

    expect(api.calls.filter((c) => c.path.endsWith('/points'))).toHaveLength(1);
  });

  it('rebases on a 409 SEQ_CONFLICT: shows the server score and warns', async () => {
    api.handlers.set('POST /tournaments/{tournamentId}/matches/{matchId}/points', () =>
      problem(409, 'SEQ_CONFLICT', { lastSeq: 9, match: apiMatch({ lastSeq: 9, version: 8, scores: [{ gameNumber: 1, score1: 7, score2: 6, isComplete: false }] }) }),
    );
    api.handlers.set('GET /tournaments/{tournamentId}/matches/{matchId}', () => ({
      status: 200,
      body: apiMatch({ lastSeq: 9, version: 8, scores: [{ gameNumber: 1, score1: 7, score2: 6, isComplete: false }] }),
    }));
    const { matchStore, scoringStore } = await setup();

    await scoringStore.updateScore('t1', 'm1', 'participant1');
    await vi.waitFor(() => expect(api.showToast).toHaveBeenCalledWith('warning', expect.stringContaining('another device')));

    await vi.waitFor(() => expect(matchStore.findMatch('m1')?.scores[0].score1).toBe(7));
    expect(scoringStore.pendingCount('m1')).toBe(0);
  });

  it('toasts a point the server refuses (UI-01)', async () => {
    api.handlers.set('POST /tournaments/{tournamentId}/matches/{matchId}/points', () => problem(409, 'MATCH_FINAL'));
    api.handlers.set('GET /tournaments/{tournamentId}/matches/{matchId}', () => ({ status: 200, body: apiMatch({ status: 'completed' }) }));
    const { scoringStore } = await setup();

    await scoringStore.updateScore('t1', 'm1', 'participant1');

    await vi.waitFor(() => expect(api.showToast).toHaveBeenCalledWith('error', expect.stringContaining('already final')));
  });

  it('keeps the match on screen when a queued point for another match is refused (#238)', async () => {
    api.handlers.set('POST /tournaments/{tournamentId}/matches/{matchId}/points', () => problem(409, 'MATCH_FINAL'));
    api.handlers.set('GET /tournaments/{tournamentId}/matches/{matchId}', (call) => ({
      status: 200,
      body: apiMatch({ id: call.init.params.path.matchId, status: 'completed', version: 9 }),
    }));
    const { matchStore, scoringStore } = await setup();
    // The scorer queues a point for match A (m1), then opens match B (m2) before A's point is answered.
    const tap = scoringStore.updateScore('t1', 'm1', 'participant1');
    matchStore.currentMatch = matchStore.applyServerMatch(apiMatch({ id: 'm2', matchNumber: 2 }) as never);
    await tap;

    await vi.waitFor(() => expect(api.showToast).toHaveBeenCalledWith('error', expect.stringContaining('already final')));
    // The refetch of A has landed (its server copy is the refused, completed one) ...
    await vi.waitFor(() => expect(matchStore.serverMatch('m1')?.status).toBe('completed'));
    // ... and B is still the match on screen.
    expect(matchStore.currentMatch?.id).toBe('m2');
  });

  it('resumes the outbox paused by a staff 401 as soon as the user signs in again (C-04)', async () => {
    let refuse = true;
    api.handlers.set('POST /tournaments/{tournamentId}/matches/{matchId}/points', (call) =>
      refuse ? problem(401, 'UNAUTHORIZED') : { status: 200, body: { match: apiMatch({ lastSeq: call.init.body?.seq, version: 5 }) } },
    );
    const { scoringStore } = await setup();
    const { useAuthStore } = await import('@/stores/auth');
    const authStore = useAuthStore();

    await scoringStore.updateScore('t1', 'm1', 'participant1');
    await vi.waitFor(() => expect(scoringStore.sessionExpiredSignal).toBe(true));
    expect(scoringStore.pendingCount('m1')).toBe(1);

    // Signs in again through the normal login (no re-PIN): the queued point is sent.
    refuse = false;
    authStore.session = { sub: 'u1', email: 'staff@example.com', accessToken: 'new-token', expiresAtMs: Date.now() + 3_600_000 };
    await vi.waitFor(() => expect(scoringStore.pendingCount('m1')).toBe(0));
    expect(scoringStore.sessionExpiredSignal).toBe(false);
    expect(api.calls.filter((c) => c.path.endsWith('/points'))).toHaveLength(2);
  });

  it('spec 06 6d: a new app version cannot reload over queued points', async () => {
    let refuse = true;
    api.handlers.set('POST /tournaments/{tournamentId}/matches/{matchId}/points', (call) =>
      refuse ? problem(401, 'UNAUTHORIZED') : { status: 200, body: { match: apiMatch({ lastSeq: call.init.body?.seq, version: 5 }) } },
    );
    const { scoringStore } = await setup();
    const { useAppUpdate } = await import('@/composables/useAppUpdate');
    const update = useAppUpdate();
    const reload = vi.fn();

    await scoringStore.updateScore('t1', 'm1', 'participant1');
    await vi.waitFor(() => expect(scoringStore.pendingCount('m1')).toBe(1));
    expect(update.unsentCount.value).toBeGreaterThanOrEqual(1);
    expect(update.reloadNow(reload)).toBe(false);
    expect(reload).not.toHaveBeenCalled();

    refuse = false;
    const { useAuthStore } = await import('@/stores/auth');
    useAuthStore().session = { sub: 'u1', email: 'staff@example.com', accessToken: 'new-token', expiresAtMs: Date.now() + 3_600_000 };
    await vi.waitFor(() => expect(scoringStore.pendingCount('m1')).toBe(0));
  });

  it('does not ask a PIN device for its PIN again when queued points of another tournament are refused (C-07)', async () => {
    // The tablet is PIN-ed into tournament tB; the point left for t1 has no credential on this device.
    api.volunteer = { tokenFor: () => null, isVolunteerDevice: true, currentSession: { tournamentId: 'tB' } };
    api.handlers.set('POST /tournaments/{tournamentId}/matches/{matchId}/points', () => problem(401, 'UNAUTHORIZED'));
    const { scoringStore } = await setup();

    await scoringStore.updateScore('t1', 'm1', 'participant1');
    await vi.waitFor(() => expect(api.calls.filter((c) => c.path.endsWith('/points'))).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(scoringStore.sessionExpiredSignal).toBe(false);
    expect(scoringStore.pendingCount('m1')).toBe(1);
  });

  it('completes the game with If-Match and retries once with the fresh version after a 412', async () => {
    let attempts = 0;
    api.handlers.set('POST /tournaments/{tournamentId}/matches/{matchId}/games/complete', () => {
      attempts += 1;
      return attempts === 1 ? problem(412, 'PRECONDITION_FAILED') : { status: 200, body: { match: apiMatch({ version: 7 }) } };
    });
    api.handlers.set('GET /tournaments/{tournamentId}/matches/{matchId}', () => ({ status: 200, body: apiMatch({ version: 6 }) }));
    const { scoringStore } = await setup();

    await scoringStore.completeCurrentGame('t1', 'm1');

    const completes = api.calls.filter((c) => c.path.endsWith('/games/complete'));
    expect(completes.map((c) => c.init.params.header?.['If-Match'])).toEqual(['"4"', '"6"']);
    expect(completes[0].init.params.header?.['Idempotency-Key']).not.toBe(completes[1].init.params.header?.['Idempotency-Key']);
    expect(completes[1].init.body).toEqual({ gameNumber: 1 });
  });

  it('spec 04: a walkover refused with 412 is not resubmitted; it refetches and says the match changed', async () => {
    api.handlers.set('POST /tournaments/{tournamentId}/matches/{matchId}/walkover', () => problem(412, 'PRECONDITION_FAILED'));
    api.handlers.set('GET /tournaments/{tournamentId}/matches/{matchId}', () => ({ status: 200, body: apiMatch({ version: 6 }) }));
    const { scoringStore } = await setup();

    await expect(scoringStore.recordWalkover('t1', 'm1', 'r1')).rejects.toThrow('This match changed. Check the score.');

    expect(api.calls.filter((c) => c.path.endsWith('/walkover'))).toHaveLength(1);
    expect(api.calls.filter((c) => c.path === 'GET /tournaments/{tournamentId}/matches/{matchId}').length).toBeGreaterThan(0);
  });

  it('does not take a point after the current game is decided', async () => {
    const { matchStore, scoringStore } = await setup();
    matchStore.applyServerMatch(apiMatch({ version: 9, scores: [{ gameNumber: 1, score1: 21, score2: 10, isComplete: false }] }) as never);

    await scoringStore.updateScore('t1', 'm1', 'participant1');

    expect(api.calls.filter((c) => c.path.endsWith('/points'))).toHaveLength(0);
  });

  it('takes a point past 21 when the category plays to 30 and the match carries no scoringConfig (C-05)', async () => {
    api.handlers.set('POST /tournaments/{tournamentId}/matches/{matchId}/points', (call) => ({
      status: 200,
      body: { match: apiMatch({ lastSeq: call.init.body?.seq, version: 10, scores: [{ gameNumber: 1, score1: 23, score2: 19, isComplete: false }] }) },
    }));
    const { matchStore, scoringStore } = await setup();
    const { useTournamentStore } = await import('@/stores/tournaments');
    const tournamentStore = useTournamentStore();
    tournamentStore.currentTournament = { id: 't1', settings: { gamesPerMatch: 3, pointsToWin: 21, mustWinBy: 2, maxPoints: 30 } } as never;
    tournamentStore.categories = [{ id: 'c1', tournamentId: 't1', scoringOverrideEnabled: true, scoringConfig: { gamesPerMatch: 3, pointsToWin: 30, mustWinBy: 2, maxPoints: 30 } }] as never;
    // A GET /matches/{id} answer or a realtime push: no scoringConfig on the match.
    matchStore.applyServerMatch(apiMatch({ version: 9, scores: [{ gameNumber: 1, score1: 22, score2: 19, isComplete: false }] }) as never);

    await scoringStore.updateScore('t1', 'm1', 'participant1');
    await vi.waitFor(() => expect(scoringStore.pendingCount('m1')).toBe(0));

    expect(api.calls.filter((c) => c.path.endsWith('/points'))).toHaveLength(1);
  });

  it('tells the scorer why a tap on a decided game is not taken (C-05)', async () => {
    const { matchStore, scoringStore } = await setup();
    matchStore.applyServerMatch(apiMatch({ version: 9, scores: [{ gameNumber: 1, score1: 21, score2: 10, isComplete: false }] }) as never);

    await scoringStore.updateScore('t1', 'm1', 'participant1');

    expect(api.showToast).toHaveBeenCalledWith('info', expect.stringContaining('Complete the game'));
  });

  it.each([
    ['walkover', 'POST /tournaments/{tournamentId}/matches/{matchId}/walkover'],
    ['manual scores', 'PUT /tournaments/{tournamentId}/matches/{matchId}/scores'],
  ])('keeps queued points when the %s command fails, and drops them once it succeeds (C-06)', async (label, route) => {
    // Offline: the point stays queued.
    api.handlers.set('POST /tournaments/{tournamentId}/matches/{matchId}/points', () => problem(503, 'UNAVAILABLE'));
    let fail = true;
    api.handlers.set(route, () => (fail ? problem(503, 'UNAVAILABLE') : { status: 200, body: { match: apiMatch({ status: 'completed', version: 5 }) } }));
    const { scoringStore } = await setup();
    const run = (): Promise<void> =>
      label === 'walkover'
        ? scoringStore.recordWalkover('t1', 'm1', 'r1')
        : scoringStore.submitManualScores('t1', 'm1', [{ gameNumber: 1, score1: 21, score2: 10, isComplete: true }]);

    await scoringStore.updateScore('t1', 'm1', 'participant1');
    await vi.waitFor(() => expect(api.calls.filter((c) => c.path.endsWith('/points')).length).toBeGreaterThan(0));
    expect(scoringStore.pendingCount('m1')).toBe(1);

    await expect(run()).rejects.toThrow();
    expect(scoringStore.pendingCount('m1')).toBe(1);

    fail = false;
    await run();
    expect(scoringStore.pendingCount('m1')).toBe(0);
  });
});
