// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { matchChannel, RealtimeClient, tournamentChannel, type RealtimeEvent, type WebSocketLike } from '../src';

class FakeSocket implements WebSocketLike {
  readyState = 0;
  sent: unknown[] = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason?: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  closed = false;
  constructor(readonly url: string) {}
  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }
  close(): void {
    this.closed = true;
    this.readyState = 3;
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }
  push(message: unknown): void {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  drop(code = 1006): void {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

const setup = (token: () => string | null = () => 'tok') => {
  const sockets: FakeSocket[] = [];
  const timers: Array<{ fn: () => void; ms: number }> = [];
  const client = new RealtimeClient({
    url: 'ws://localhost/ws',
    getToken: token,
    createSocket: (url) => {
      const s = new FakeSocket(url);
      sockets.push(s);
      return s;
    },
    setTimer: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
    clearTimer: () => undefined,
    random: () => 0,
  });
  const runTimers = (filter?: (ms: number) => boolean): void => {
    const due = timers.splice(0).filter((t) => (filter ? filter(t.ms) : true));
    due.forEach((t) => t.fn());
  };
  return { client, sockets, timers, runTimers };
};

const matchEvent = (version: number, channel = 'tournament/t1', matchId = 'm1') => ({
  type: 'matchUpdated',
  channel,
  sentAt: new Date().toISOString(),
  data: { tournamentId: 't1', matchId, version, match: { id: matchId, version, scores: [] }, reason: 'point' },
});

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('RealtimeClient', () => {
  it('connects lazily with the token and subscribes on open', async () => {
    const { client, sockets } = setup();
    client.subscribe(tournamentChannel('t1'), { onEvents: vi.fn() });
    await flush();
    expect(sockets).toHaveLength(1);
    expect(sockets[0].url).toBe('ws://localhost/ws?token=tok');
    sockets[0].open();
    expect(sockets[0].sent).toEqual([{ action: 'subscribe', channel: 'tournament/t1' }]);
    expect(client.currentStatus).toBe('open');
  });

  it('coalesces a burst to the latest version per match and drops stale versions', async () => {
    const { client, sockets, runTimers } = setup();
    const batches: RealtimeEvent[][] = [];
    client.subscribe('tournament/t1', { onEvents: (events) => batches.push([...events]) });
    await flush();
    sockets[0].open();
    sockets[0].push(matchEvent(2));
    sockets[0].push(matchEvent(3));
    sockets[0].push(matchEvent(1));
    sockets[0].push(matchEvent(5, 'tournament/t1', 'm2'));
    runTimers((ms) => ms === 50);
    expect(batches).toHaveLength(1);
    expect(batches[0].map((e) => (e.type === 'matchUpdated' ? `${e.matchId}@${e.version}` : e.type))).toEqual(['m1@3', 'm2@5']);
    sockets[0].push(matchEvent(3));
    runTimers((ms) => ms === 50);
    expect(batches).toHaveLength(1);
  });

  it('delivers scheduleUpdated, one per venue day per flush, and drops malformed ones', async () => {
    const { client, sockets, runTimers } = setup();
    const batches: RealtimeEvent[][] = [];
    client.subscribe('tournament/t1', { onEvents: (events) => batches.push([...events]) });
    await flush();
    sockets[0].open();
    const day = (d: string, version: number) => ({ type: 'scheduleUpdated', channel: 'tournament/t1', data: { tournamentId: 't1', venueId: 'v1', day: d, version } });
    sockets[0].push(day('2026-12-05', 3));
    sockets[0].push(day('2026-12-05', 4));
    sockets[0].push(day('2026-12-06', 1));
    sockets[0].push({ type: 'scheduleUpdated', channel: 'tournament/t1', data: { tournamentId: 't1', venueId: 'v1', day: '2026-12-07' } });
    runTimers((ms) => ms === 50);
    expect(batches[0]).toEqual([
      { type: 'scheduleUpdated', channel: 'tournament/t1', tournamentId: 't1', venueId: 'v1', day: '2026-12-05', version: 4 },
      { type: 'scheduleUpdated', channel: 'tournament/t1', tournamentId: 't1', venueId: 'v1', day: '2026-12-06', version: 1 },
    ]);
  });

  it('respects a version floor from a REST read', async () => {
    const { client, sockets, runTimers } = setup();
    const onEvents = vi.fn();
    client.subscribe(matchChannel('t1', 'm1'), { onEvents });
    await flush();
    sockets[0].open();
    client.noteVersion('m1', 7);
    sockets[0].push(matchEvent(7, 'match/t1/m1'));
    runTimers((ms) => ms === 50);
    expect(onEvents).not.toHaveBeenCalled();
    sockets[0].push(matchEvent(8, 'match/t1/m1'));
    runTimers((ms) => ms === 50);
    expect(onEvents).toHaveBeenCalledTimes(1);
  });

  it('reconnects with backoff after a drop, resubscribes and asks every subscriber to resync', async () => {
    let n = 0;
    const { client, sockets, timers, runTimers } = setup(() => `tok${++n}`);
    const onResync = vi.fn();
    client.subscribe('tournament/t1', { onEvents: vi.fn(), onResync });
    await flush();
    sockets[0].open();
    expect(onResync).not.toHaveBeenCalled();
    sockets[0].drop(4401);
    expect(client.currentStatus).toBe('reconnecting');
    expect(timers.some((t) => t.ms >= 250)).toBe(true);
    runTimers((ms) => ms !== 240_000);
    await flush();
    expect(sockets).toHaveLength(2);
    expect(sockets[1].url).toContain('token=tok2');
    sockets[1].open();
    expect(sockets[1].sent).toEqual([{ action: 'subscribe', channel: 'tournament/t1' }]);
    expect(onResync).toHaveBeenCalledTimes(1);
  });

  it('passes server resync envelopes and channel errors to the subscribers', async () => {
    const { client, sockets } = setup();
    const onResync = vi.fn();
    const onError = vi.fn();
    client.subscribe('tournament/t1', { onEvents: vi.fn(), onResync, onError });
    await flush();
    sockets[0].open();
    sockets[0].push({ type: 'resync', channel: 'tournament/t1', sentAt: '', data: { tournamentId: 't1' } });
    sockets[0].push({ type: 'error', channel: 'tournament/t1', sentAt: '', data: { code: 'FORBIDDEN_CHANNEL', detail: 'no' } });
    expect(onResync).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith('FORBIDDEN_CHANNEL', 'no');
  });

  it('unsubscribes and closes the socket when the last subscriber leaves', async () => {
    const { client, sockets } = setup();
    const off = client.subscribe('tournament/t1', { onEvents: vi.fn() });
    await flush();
    sockets[0].open();
    off();
    expect(sockets[0].sent).toContainEqual({ action: 'unsubscribe', channel: 'tournament/t1' });
    expect(sockets[0].closed).toBe(true);
    expect(client.currentStatus).toBe('idle');
  });

  it('sends the subscriber since on every (re)subscribe and passes sentAt on match events', async () => {
    const { client, sockets, runTimers } = setup();
    const held: { since?: string } = {};
    const onEvents = vi.fn();
    client.subscribe(tournamentChannel('t1'), { onEvents, since: () => held.since });
    await flush();
    sockets[0].open();
    expect(sockets[0].sent).toEqual([{ action: 'subscribe', channel: 'tournament/t1' }]);
    const event = matchEvent(1);
    sockets[0].push(event);
    runTimers();
    expect((onEvents.mock.calls[0][0] as RealtimeEvent[])[0]).toMatchObject({ type: 'matchUpdated', sentAt: event.sentAt });

    held.since = '2026-11-30T10:00:00.000Z';
    sockets[0].drop();
    runTimers();
    await flush();
    sockets[1].open();
    expect(sockets[1].sent).toEqual([{ action: 'subscribe', channel: 'tournament/t1', since: held.since }]);
  });

  it('rejects malformed channel names', () => {
    const { client } = setup();
    expect(() => client.subscribe('matches/x', { onEvents: vi.fn() })).toThrow(/Invalid realtime channel/);
  });
});
