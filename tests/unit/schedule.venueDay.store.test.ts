// Schedule store, venue-day half (spec 03 PR 3c): every ledger command sends If-Match with the held version; a race
// (412 or 409 STALE_WRITE) reloads the day and resends the same intent once with a new idempotency key, and the
// organizer is always told the outcome. scheduleUpdated for the held day with a newer version reloads it.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

interface Handlers {
  onEvents: (events: Array<Record<string, unknown>>) => void;
  onResync?: () => void;
}

interface Sent {
  readonly path: string;
  readonly header?: Record<string, string>;
  readonly body?: unknown;
}

const deps = vi.hoisted(() => ({
  sent: [] as Sent[],
  serverVersion: 3,
  /** Answers for the next writes, in order: a status to refuse with (and its code), or undefined to accept. */
  refusals: [] as Array<{ status: number; code: string; detail: string } | undefined>,
  handlers: new Map<string, Handlers>(),
}));

const day = (version: number) => ({ venueId: 'v1', day: '2026-12-05', version, windows: [], slots: [], busy: [], unscheduled: [], planConflicts: [] });

vi.mock('@/services/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/api')>();
  const write = async (path: string, init: { params: { header?: Record<string, string> }; body?: unknown }) => {
    deps.sent.push({ path, header: init.params.header, body: init.body });
    const refusal = deps.refusals.shift();
    if (refusal) return { data: undefined, error: { status: refusal.status, code: refusal.code, detail: refusal.detail, title: 'x', type: 'about:blank' }, response: { ok: false, status: refusal.status } };
    deps.serverVersion += 1;
    const after = day(deps.serverVersion);
    return { data: path.endsWith('/generate') ? { venueDay: after, unscheduled: [] } : path.endsWith('/fixtures') ? { venueDay: after, unscheduled: [], fixtures: [{ key: 's1-G1-R1', matchId: 'm1' }], incomplete: [] } : after, error: undefined, response: { ok: true, status: 200 } };
  };
  return {
    ...actual,
    api: {
      GET: async (path: string) => {
        deps.sent.push({ path });
        return { data: day(deps.serverVersion), error: undefined, response: { ok: true, status: 200 } };
      },
      PUT: write,
      POST: write,
      DELETE: write,
    },
  };
});

vi.mock('@/services/realtime', () => ({
  getRealtimeClient: () => ({
    subscribe: (channel: string, handlers: Handlers) => {
      deps.handlers.set(channel, handlers);
      return () => deps.handlers.delete(channel);
    },
  }),
  tournamentChannel: (id: string) => `tournament/${id}`,
}));

const { useMatchScheduleStore } = await import('@/stores/schedule');

const D = '2026-12-05';
const slot = { courtId: 'c1', startAt: `${D}T09:00:00.000Z`, endAt: `${D}T09:30:00.000Z` };
const writes = () => deps.sent.filter((s) => s.header);

describe('schedule store, venue day', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    deps.sent = [];
    deps.serverVersion = 3;
    deps.refusals = [];
    deps.handlers.clear();
  });

  it('loads the day first, then sends the held version as If-Match', async () => {
    const store = useMatchScheduleStore();
    await store.placeSlot('t1', D, 'm1', slot);
    expect(deps.sent[0].path).toBe('/tournaments/{tournamentId}/venue-days/{day}');
    expect(writes()[0].header?.['If-Match']).toBe('"3"');
    expect(store.version).toBe(4);
    expect(store.notice).toBeNull();
  });

  it.each([
    [412, 'PRECONDITION_FAILED'],
    [409, 'STALE_WRITE'],
  ])('after a %i %s reloads, resends once with a new key and says it was applied', async (status, code) => {
    const store = useMatchScheduleStore();
    await store.loadVenueDay('t1', D);
    deps.serverVersion = 5; // another organizer wrote twice
    deps.refusals = [{ status, code, detail: 'changed' }];
    await store.setLocks('t1', D, ['m1'], true);
    const [first, second] = writes();
    expect(first.header?.['If-Match']).toBe('"3"');
    expect(second.header?.['If-Match']).toBe('"5"');
    expect(second.header?.['Idempotency-Key']).not.toBe(first.header?.['Idempotency-Key']);
    expect(second.body).toEqual(first.body);
    expect(store.notice).toEqual({ kind: 'rechecked', text: 'Someone else changed the schedule. Your change was re-checked and applied.' });
  });

  it('says the re-checked change was refused, with the conflict, and rethrows', async () => {
    const store = useMatchScheduleStore();
    await store.loadVenueDay('t1', D);
    deps.refusals = [{ status: 412, code: 'PRECONDITION_FAILED', detail: 'changed' }, { status: 409, code: 'COURT_BUSY', detail: 'Court 1 is taken by QF2 at 09:00' }];
    await expect(store.placeSlot('t1', D, 'm1', slot)).rejects.toMatchObject({ code: 'COURT_BUSY' });
    expect(writes()).toHaveLength(2);
    expect(store.notice).toEqual({ kind: 'refused', text: 'Someone else changed the schedule. Your change was re-checked and refused: Court 1 is taken by QF2 at 09:00' });
  });

  it('does not resend a plain refusal', async () => {
    const store = useMatchScheduleStore();
    await store.loadVenueDay('t1', D);
    deps.refusals = [{ status: 409, code: 'COURT_BUSY', detail: 'taken' }];
    await expect(store.publishDay('t1', D, 'cat1')).rejects.toMatchObject({ code: 'COURT_BUSY' });
    expect(writes()).toHaveLength(1);
    expect(store.notice).toBeNull();
  });

  it('keeps the day a generate returns', async () => {
    const store = useMatchScheduleStore();
    const result = await store.generateDay('t1', D, { categoryIds: ['cat1'], mode: 'sequential', startAt: `${D}T09:00:00.000Z` });
    expect(result.unscheduled).toEqual([]);
    expect(store.version).toBe(4);
  });

  it('publishes league fixtures on the session day with the ledger version and keeps the day it returns (spec 05 5a-2b)', async () => {
    const store = useMatchScheduleStore();
    const result = await store.publishLeagueFixtures('l1', D, 's1');
    const [sent] = writes();
    expect(sent.path).toBe('/tournaments/{tournamentId}/league-sessions/{sessionId}/fixtures');
    expect(sent.header?.['If-Match']).toBe('"3"');
    expect(result.fixtures).toEqual([{ key: 's1-G1-R1', matchId: 'm1' }]);
    expect(store.version).toBe(4);
  });

  it('reloads on a newer scheduleUpdated for the held day and shows the notice for 5 s', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const store = useMatchScheduleStore();
      await store.loadVenueDay('t1', D);
      store.watchVenueDay('t1');
      const on = deps.handlers.get('tournament/t1')!;
      const event = (d: string, version: number) => ({ type: 'scheduleUpdated', tournamentId: 't1', venueId: 'v1', day: d, version });

      deps.sent = [];
      on.onEvents([event(D, 3), event('2026-12-06', 9)]);
      expect(deps.sent).toEqual([]);
      expect(store.notice).toBeNull();

      deps.serverVersion = 4;
      on.onEvents([event(D, 4)]);
      await vi.waitFor(() => expect(store.version).toBe(4));
      expect(store.notice).toEqual({ kind: 'remote', text: 'Updated by another organizer' });
      vi.advanceTimersByTime(5000);
      expect(store.notice).toBeNull();

      on.onResync?.();
      await vi.waitFor(() => expect(deps.sent.filter((s) => !s.header)).toHaveLength(2));
    } finally {
      vi.useRealTimers();
    }
  });
});
