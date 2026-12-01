// Scorer store against a fake API: points go through the shared ScoreOutbox in seq order with the PIN session
// token, a conflict rebases without changing the open match (web issue #238), and the game is closed with
// If-Match only after the queue drained.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

interface Req {
  method: string;
  path: string;
  headers: Headers;
  body: unknown;
}

const json = (status: number, body: unknown, contentType = 'application/json'): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': contentType } });

const serverMatch = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'm1',
  tournamentId: 't1',
  categoryId: 'c1',
  round: 1,
  matchNumber: 1,
  status: 'in_progress',
  participant1Id: 'r1',
  participant2Id: 'r2',
  participant1Name: 'Novak',
  participant2Name: 'Chen',
  scores: [{ gameNumber: 1, score1: 0, score2: 0, isComplete: false }],
  scoringConfig: { gamesPerMatch: 3, pointsToWin: 21, mustWinBy: 2, maxPoints: 30 },
  version: 1,
  lastSeq: 0,
  createdAt: '2026-11-27T10:00:00Z',
  updatedAt: '2026-11-27T10:00:00Z',
  ...over,
});

let requests: Req[] = [];
let handler: (req: Req) => Response | Promise<Response>;

const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};

const loadStores = async () => {
  vi.resetModules();
  vi.stubGlobal('fetch', async (input: Request | string, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const text = await request.text();
    const req: Req = { method: request.method, path: new URL(request.url).pathname, headers: request.headers, body: text ? JSON.parse(text) : undefined };
    requests.push(req);
    return handler(req);
  });
  const { useSessionStore } = await import('../src/stores/session');
  const { useScorerStore } = await import('../src/stores/scorer');
  setActivePinia(createPinia());
  const session = useSessionStore();
  session.pinSessions = { t1: { tournamentId: 't1', sessionToken: 'pin-token', expiresAtMs: Date.now() + 3_600_000, tournamentName: 'Open' } };
  return { session, scorer: useScorerStore() };
};

describe('scorer store', () => {
  let state: Record<string, unknown>;

  beforeEach(() => {
    requests = [];
    state = serverMatch();
    handler = (req) => {
      if (req.method === 'GET' && req.path.endsWith('/matches/m1')) return json(200, state);
      if (req.method === 'POST' && req.path.endsWith('/points')) {
        const body = req.body as { seq: number; side: string; delta: number };
        const scores = (state.scores as Array<Record<string, number | boolean>>).map((g) => ({ ...g }));
        const game = scores.find((g) => !g.isComplete)!;
        if (body.side === 'participant1') (game.score1 as number) += body.delta;
        else (game.score2 as number) += body.delta;
        state = { ...state, scores, lastSeq: body.seq, version: (state.version as number) + 1 };
        // Command answers may leave out display names; the pad keeps them from the last full read.
        return json(200, { match: { ...state, participant1Name: null, participant2Name: undefined }, gameCompleted: false, matchCompleted: false });
      }
      return json(404, { status: 404, title: 'Not found' }, 'application/problem+json');
    };
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends taps in seq order with the PIN token and an Idempotency-Key', async () => {
    const { scorer } = await loadStores();
    await scorer.open('t1', 'm1');
    await scorer.tap('participant1');
    await scorer.tap('participant2');
    await flush();
    const points = requests.filter((r) => r.path.endsWith('/points'));
    expect(points.map((r) => (r.body as { seq: number }).seq)).toEqual([1, 2]);
    expect(points[0].headers.get('Authorization')).toBe('Bearer pin-token');
    expect(points[0].headers.get('Idempotency-Key')).toBeTruthy();
    expect(scorer.view?.left).toMatchObject({ points: 1, name: 'Novak' });
    expect(scorer.view?.right).toMatchObject({ points: 1, name: 'Chen' });
    expect(scorer.chip.tone).toBe('synced');
    expect(scorer.canUndo).toBe(true);
  });

  it('keeps taps on the phone while offline and shows them on the pad', async () => {
    const { scorer } = await loadStores();
    await scorer.open('t1', 'm1');
    handler = () => {
      throw new TypeError('Failed to fetch');
    };
    await scorer.tap('participant1');
    await scorer.tap('participant1');
    await flush();
    expect(scorer.pending).toBe(2);
    expect(scorer.view?.left.points).toBe(2);
    expect(scorer.chip.tone).toBe('queued');
  });

  it('rebases on a conflict without switching the open match (issue #238)', async () => {
    const { scorer } = await loadStores();
    await scorer.open('t1', 'm1');
    const moved = serverMatch({ lastSeq: 5, version: 6, scores: [{ gameNumber: 1, score1: 3, score2: 2, isComplete: false }] });
    handler = (req) => {
      if (req.path.endsWith('/points')) return json(409, { status: 409, title: 'Conflict', code: 'SEQ_CONFLICT', match: moved, lastSeq: 5 }, 'application/problem+json');
      return json(200, moved);
    };
    await scorer.tap('participant1');
    await flush();
    expect(scorer.activeMatchId).toBe('m1');
    expect(scorer.notice).toMatch(/another device/);
    expect(scorer.view?.left.points).toBe(3);
    expect(scorer.pending).toBe(0);
  });

  it('refuses a tap past game point locally, then closes the game with If-Match', async () => {
    state = serverMatch({ scores: [{ gameNumber: 1, score1: 20, score2: 10, isComplete: false }], lastSeq: 30, version: 31 });
    const { scorer } = await loadStores();
    const base = handler;
    handler = (req) => {
      if (req.path.endsWith('/games/complete')) {
        state = {
          ...state,
          version: (state.version as number) + 1,
          scores: [{ gameNumber: 1, score1: 21, score2: 10, isComplete: true, winnerId: 'r1' }, { gameNumber: 2, score1: 0, score2: 0, isComplete: false }],
        };
        return json(200, { match: state, gameCompleted: true, matchCompleted: false });
      }
      return base(req);
    };
    await scorer.open('t1', 'm1');
    const point = await scorer.tap('participant1');
    expect(point.gameDecided).toBe(true);
    expect((await scorer.tap('participant2')).accepted).toBe(false);
    const result = await scorer.closeGame();
    expect(result.matchCompleted).toBe(false);
    const close = requests.find((r) => r.path.endsWith('/games/complete'))!;
    expect(close.headers.get('If-Match')).toBe('"32"');
    expect(close.body).toEqual({ gameNumber: 1 });
    expect(scorer.view?.gameNumber).toBe(2);
    expect(scorer.view?.left.gamesWon).toBe(1);
  });

  it('spec 04: a finalise refused with 412 is not resubmitted; the match reloads and the scorer is told to check', async () => {
    const { scorer } = await loadStores();
    const base = handler;
    handler = (req) => {
      if (req.path.endsWith('/walkover')) {
        state = { ...state, version: 9, scores: [{ gameNumber: 1, score1: 4, score2: 2, isComplete: false }] };
        return json(412, { status: 412, title: 'Precondition failed', code: 'VERSION_MISMATCH' }, 'application/problem+json');
      }
      return base(req);
    };
    await scorer.open('t1', 'm1');
    await expect(scorer.walkover('participant1', 'no_show')).rejects.toThrow('This match changed. Check the score.');
    expect(requests.filter((r) => r.path.endsWith('/walkover'))).toHaveLength(1);
    expect(scorer.view?.left.points).toBe(4);
  });

  it('pauses on 401 and asks for the PIN again, keeping the taps', async () => {
    const { scorer } = await loadStores();
    await scorer.open('t1', 'm1');
    handler = () => json(401, { status: 401, title: 'Unauthorized' }, 'application/problem+json');
    await scorer.tap('participant2');
    await flush();
    expect(scorer.authPaused).toBe(true);
    expect(scorer.pending).toBe(1);
    expect(scorer.chip.tone).toBe('auth');
  });

  it('#280: shows who serves from which court once the server is chosen', async () => {
    const { scorer } = await loadStores();
    await scorer.open('t1', 'm1');
    expect(scorer.serve).toBeNull();
    scorer.setServer('participant1');
    expect(scorer.serve).toMatchObject({ servingSide: 'participant1', court: 'right' });
    await scorer.tap('participant1');
    await flush();
    expect(scorer.serve).toMatchObject({ servingSide: 'participant1', court: 'left' });
    await scorer.tap('participant2');
    await flush();
    expect(scorer.serve).toMatchObject({ servingSide: 'participant2', court: 'left' });
  });
});
