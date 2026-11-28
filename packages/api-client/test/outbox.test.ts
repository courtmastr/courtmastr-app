// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { applyPendingEvents, MemoryOutboxStorage, ScoreOutbox, type OutboxEvent, type OutboxMatch, type SendOutcome } from '../src';

const match = (lastSeq: number, score1 = 0, score2 = 0): OutboxMatch =>
  ({
    id: 'm1',
    tournamentId: 't1',
    categoryId: 'c1',
    round: 1,
    matchNumber: 1,
    status: 'in_progress',
    scores: [{ gameNumber: 1, score1, score2, isComplete: false }],
    version: lastSeq + 1,
    lastSeq,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  }) as OutboxMatch;

const makeOutbox = (send: (event: OutboxEvent) => Promise<SendOutcome>, storage = new MemoryOutboxStorage(), extra: Partial<ConstructorParameters<typeof ScoreOutbox>[0]> = {}) => {
  let n = 0;
  const listener = {
    onApplied: vi.fn(),
    onRebase: vi.fn(),
    onRejected: vi.fn(),
    onAuthRequired: vi.fn(),
    onRetry: vi.fn(),
    onChange: vi.fn(),
  };
  const timers: Array<() => void> = [];
  const outbox = new ScoreOutbox({
    storage,
    send,
    listener,
    newEventId: () => `e${++n}`,
    setTimer: (fn) => {
      timers.push(fn);
      return timers.length;
    },
    clearTimer: () => undefined,
    random: () => 0.5,
    ...extra,
  });
  return { outbox, listener, timers, storage };
};

const tap = { tournamentId: 't1', matchId: 'm1', gameNumber: 1, side: 'participant1' as const, delta: 1 as const };

describe('ScoreOutbox', () => {
  it('persists a tap before sending and numbers seq after the server lastSeq and queued events', async () => {
    const storage = new MemoryOutboxStorage();
    const put = vi.spyOn(storage, 'put');
    let release: () => void = () => undefined;
    const send = vi.fn((event: OutboxEvent) => new Promise<SendOutcome>((resolve) => { release = () => resolve({ kind: 'applied', match: match(event.seq) }); }));
    const { outbox } = makeOutbox(send, storage);

    const first = await outbox.enqueue({ ...tap, lastSeq: 4 });
    const second = await outbox.enqueue({ ...tap, lastSeq: 4 });

    expect(put).toHaveBeenCalledTimes(2);
    expect(first.seq).toBe(5);
    expect(second.seq).toBe(6);
    expect(outbox.pendingCount('m1')).toBe(2);
    // One request in flight per match.
    expect(send).toHaveBeenCalledTimes(1);
    release();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    release();
    await vi.waitFor(() => expect(outbox.pendingCount('m1')).toBe(0));
    expect(send.mock.calls.map(([e]) => e.seq)).toEqual([5, 6]);
    expect((await storage.load()).length).toBe(0);
  });

  it('rebases on a 409 conflict: drops the match queue and hands over the server match', async () => {
    const server = match(9, 11, 3);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => { release = r; });
    const send = vi.fn(async (): Promise<SendOutcome> => {
      await gate;
      return { kind: 'conflict', code: 'SEQ_CONFLICT', message: 'moved', match: server, lastSeq: 9 };
    });
    const { outbox, listener } = makeOutbox(send);
    await outbox.enqueue({ ...tap, lastSeq: 4 });
    await outbox.enqueue({ ...tap, lastSeq: 4 });
    release();
    await vi.waitFor(() => expect(listener.onRebase).toHaveBeenCalled());
    expect(listener.onRebase).toHaveBeenCalledWith('m1', expect.objectContaining({ code: 'SEQ_CONFLICT', dropped: 2, match: server }));
    expect(outbox.pendingCount('m1')).toBe(0);
  });

  it('drops the queue and reports MATCH_FINAL and other rejections', async () => {
    const final = makeOutbox(async () => ({ kind: 'final', message: 'over' }));
    await final.outbox.enqueue({ ...tap, lastSeq: 0 });
    await vi.waitFor(() => expect(final.listener.onRejected).toHaveBeenCalledWith(expect.objectContaining({ seq: 1 }), expect.objectContaining({ code: 'MATCH_FINAL', dropped: 1 })));

    const rejected = makeOutbox(async () => ({ kind: 'rejected', code: 'POINT_NOT_ALLOWED', message: 'no' }));
    await rejected.outbox.enqueue({ ...tap, lastSeq: 0 });
    await vi.waitFor(() => expect(rejected.listener.onRejected).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ code: 'POINT_NOT_ALLOWED' })));
    expect(rejected.outbox.pendingCount()).toBe(0);
  });

  it('keeps events on network errors and retries with backoff', async () => {
    let fail = true;
    const send = vi.fn(async (event: OutboxEvent): Promise<SendOutcome> => (fail ? { kind: 'retry', message: 'offline' } : { kind: 'applied', match: match(event.seq) }));
    const { outbox, listener, timers } = makeOutbox(send);
    await outbox.enqueue({ ...tap, lastSeq: 0 });
    await vi.waitFor(() => expect(listener.onRetry).toHaveBeenCalledTimes(1));
    expect(outbox.pendingCount('m1')).toBe(1);
    fail = false;
    timers.shift()?.();
    await vi.waitFor(() => expect(listener.onApplied).toHaveBeenCalledTimes(1));
    expect(outbox.pendingCount()).toBe(0);
  });

  it('treats a thrown send as retryable', async () => {
    const { outbox, listener } = makeOutbox(async () => { throw new TypeError('Failed to fetch'); });
    await outbox.enqueue({ ...tap, lastSeq: 0 });
    await vi.waitFor(() => expect(listener.onRetry).toHaveBeenCalledWith(expect.anything(), 'Failed to fetch', 1));
  });

  it('pauses on 401 and replays after resume()', async () => {
    let authorized = false;
    const send = vi.fn(async (event: OutboxEvent): Promise<SendOutcome> => (authorized ? { kind: 'applied', match: match(event.seq) } : { kind: 'unauthorized', message: 'expired' }));
    const { outbox, listener } = makeOutbox(send);
    await outbox.enqueue({ ...tap, lastSeq: 0 });
    await vi.waitFor(() => expect(listener.onAuthRequired).toHaveBeenCalledWith('expired', 't1'));
    expect(outbox.isPaused()).toBe(true);
    await outbox.enqueue({ ...tap, lastSeq: 0 });
    expect(send).toHaveBeenCalledTimes(1);
    authorized = true;
    outbox.resume();
    await vi.waitFor(() => expect(outbox.pendingCount()).toBe(0));
    expect(send.mock.calls.map(([e]) => e.seq)).toEqual([1, 1, 2]);
  });

  it('pauses only the tournament whose credential is refused; other queues keep sending, no re-prompt per queue (C-07)', async () => {
    // Shared tablet: 2 points left for tournament A (no credential any more), now scoring tournament B.
    const send = vi.fn(async (event: OutboxEvent): Promise<SendOutcome> =>
      event.tournamentId === 'tA' ? { kind: 'unauthorized', message: 'no credential' } : { kind: 'applied', match: match(event.seq) },
    );
    const { outbox, listener } = makeOutbox(send);
    await outbox.enqueue({ ...tap, tournamentId: 'tA', matchId: 'a1', lastSeq: 0 });
    await outbox.enqueue({ ...tap, tournamentId: 'tA', matchId: 'a2', lastSeq: 0 });
    await vi.waitFor(() => expect(outbox.isPaused('tA')).toBe(true));
    expect(listener.onAuthRequired).toHaveBeenCalledTimes(1);
    expect(listener.onAuthRequired).toHaveBeenCalledWith('no credential', 'tA');

    // Every B point syncs right away, without a resume() per point.
    for (let i = 0; i < 3; i += 1) await outbox.enqueue({ ...tap, tournamentId: 'tB', matchId: 'b1', lastSeq: 0 });
    await vi.waitFor(() => expect(outbox.pendingCount('b1')).toBe(0));
    expect(outbox.isPaused('tB')).toBe(false);
    expect(new Set(send.mock.calls.filter(([e]) => e.tournamentId === 'tB').map(([e]) => e.eventId)).size).toBe(3);

    // A stays parked: its points are kept, not re-sent while paused.
    await outbox.flushAll();
    expect(outbox.pendingCount('a1') + outbox.pendingCount('a2')).toBe(2);
    expect(send.mock.calls.filter(([e]) => e.tournamentId === 'tA')).toHaveLength(1);
  });

  it('reloads a durable queue on init and expires events older than the TTL', async () => {
    const storage = new MemoryOutboxStorage();
    const now = 1_000_000_000;
    await storage.put({ ...tap, eventId: 'old', seq: 1, createdAt: now - 73 * 3600_000 });
    await storage.put({ ...tap, eventId: 'fresh', seq: 2, createdAt: now - 1000 });
    const { outbox } = makeOutbox(async () => ({ kind: 'retry', message: 'offline' }), storage, { now: () => now });
    await outbox.init();
    expect(outbox.pending('m1').map((e) => e.eventId)).toEqual(['fresh']);
    expect((await storage.load()).map((e) => e.eventId)).toEqual(['fresh']);
  });

  it('applies only unapplied events for optimistic display', () => {
    const events: OutboxEvent[] = [
      { ...tap, eventId: 'a', seq: 5, createdAt: 0 },
      { ...tap, eventId: 'b', seq: 6, createdAt: 0 },
      { ...tap, eventId: 'c', seq: 7, side: 'participant2', createdAt: 0 },
    ];
    // The server already applied seq 5 (a WebSocket push beat the HTTP answer).
    const shown = applyPendingEvents(match(5, 3, 1), events);
    expect(shown.scores[0]).toMatchObject({ score1: 4, score2: 2 });
    expect(applyPendingEvents(match(7, 3, 1), events).scores[0]).toMatchObject({ score1: 3, score2: 1 });
  });
});
