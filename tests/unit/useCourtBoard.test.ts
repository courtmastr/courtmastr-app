// Spec 02 sections 4.1 and 4.3: board to cards and queue, which realtime events reload the board (debounced), and
// readable errors for refused floor commands.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, ref } from 'vue';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import type { Schema } from '@/services/api';

interface Handlers {
  onEvents: (events: Array<Record<string, unknown>>) => void;
  onResync?: () => void;
}

const deps = vi.hoisted(() => ({
  handlers: new Map<string, Handlers>(),
  loadBoard: vi.fn(),
  board: null as unknown,
  toasts: [] as Array<[string, string]>,
  held: new Map<string, Record<string, unknown>>(),
}));

vi.mock('@/services/realtime', () => ({
  getRealtimeClient: () => ({
    subscribe: (channel: string, handlers: Handlers) => {
      deps.handlers.set(channel, handlers);
      return () => deps.handlers.delete(channel);
    },
  }),
  tournamentChannel: (id: string) => `tournament/${id}`,
}));
vi.mock('@/stores/courtQueue', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/stores/courtQueue')>();
  return {
    ...actual,
    useCourtQueueStore: () => ({
      get board() { return deps.board; },
      boardTournamentId: 't1',
      boardError: null,
      loadBoard: deps.loadBoard,
      callToCourt: vi.fn().mockRejectedValue(new actual.CourtChangedError()),
      isBusy: () => false,
    }),
  };
});
vi.mock('@/stores/matches', () => ({ useMatchStore: () => ({ findMatch: (id: string) => deps.held.get(id) }) }));
vi.mock('@/stores/notifications', () => ({ useNotificationStore: () => ({ showToast: (t: string, m: string) => deps.toasts.push([t, m]) }) }));

import { ApiError } from '@/services/api';
import { BOARD_RELOAD_DEBOUNCE_MS, eventsChangeBoard, floorCourts, floorErrorText, mapBoard, useCourtBoard, type UseCourtBoard } from '@/features/tournaments/composables/useCourtBoard';
import { CourtChangedError, COURT_CHANGED_MESSAGE } from '@/stores/courtQueue';

const court = (id: string, status = 'available') => ({ id, tournamentId: 't1', name: `Court ${id}`, number: Number(id.slice(1)), status, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z' });
const apiMatch = (id: string, overrides: Record<string, unknown> = {}) => ({ id, tournamentId: 't1', categoryId: 'cat', round: 1, matchNumber: 1, participant1Id: 'r1', participant2Id: 'r2', status: 'scheduled', scores: [], version: 2, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', ...overrides });

const board = (): Schema<'CourtBoard'> =>
  ({
    courts: [
      { court: court('c1'), currentMatch: apiMatch('live', { status: 'in_progress', courtId: 'c1' }), onDeckMatch: apiMatch('deck', { calledCourtId: 'c1' }), calledAt: '2026-12-01T10:00:00Z' },
      { court: court('c2'), currentMatch: null, onDeckMatch: null, calledAt: null },
      { court: court('c3', 'maintenance'), currentMatch: null, onDeckMatch: null, calledAt: null },
    ],
    waiting: [
      { match: apiMatch('w1'), blockers: [] },
      { match: apiMatch('w2'), blockers: [{ code: 'REST_TIME', soft: true }] },
      { match: apiMatch('w3'), blockers: [{ code: 'PLAYER_BUSY', soft: false }, { code: 'REST_TIME', soft: true }] },
    ],
  }) as unknown as Schema<'CourtBoard'>;

describe('mapBoard', () => {
  it('maps courts, on-deck and called time, and classifies blockers', () => {
    const mapped = mapBoard(board());
    expect(mapped.courts[0].currentMatch?.id).toBe('live');
    expect(mapped.courts[0].onDeckMatch?.id).toBe('deck');
    expect(mapped.courts[0].calledAt?.toISOString()).toBe('2026-12-01T10:00:00.000Z');
    expect(mapped.courts[1].onDeckMatch).toBeNull();
    expect(mapped.waiting.map((w) => [w.match.id, w.hardBlocked, w.overridable])).toEqual([
      ['w1', false, false],
      ['w2', false, true],
      ['w3', true, false],
    ]);
  });

  it('uses the store copy when it is as new (live score), the board copy when the store is older', () => {
    const live = (id: string) => (id === 'live' ? ({ id, version: 3, status: 'in_progress', scores: [{ gameNumber: 1, score1: 5, score2: 3, isComplete: false }] } as never) : id === 'deck' ? ({ id, version: 1 } as never) : undefined);
    const mapped = mapBoard(board(), live);
    expect(mapped.courts[0].currentMatch?.scores[0].score1).toBe(5);
    expect(mapped.courts[0].onDeckMatch?.version).toBe(2);
  });

  it('is empty without a board', () => {
    expect(mapBoard(null)).toEqual({ courts: [], waiting: [] });
  });
});

describe('floorCourts (QA-05)', () => {
  it('counts a court with a live or called match as in use, never free, and leaves maintenance out', () => {
    const { free, inUse } = floorCourts(mapBoard(board()).courts);
    expect(free.map((c) => c.id)).toEqual(['c2']);
    expect(inUse.map((c) => c.id)).toEqual(['c1']);
  });

  it('trusts the board over a stale court status: an in_use court with nothing on it is still in use, an available court with a call is not free', () => {
    const entries = mapBoard({
      courts: [
        { court: court('c1', 'in_use'), currentMatch: null, onDeckMatch: null, calledAt: null },
        { court: court('c2'), currentMatch: null, onDeckMatch: apiMatch('deck', { calledCourtId: 'c2' }), calledAt: null },
      ],
      waiting: [],
    } as unknown as Schema<'CourtBoard'>).courts;
    const { free, inUse } = floorCourts(entries);
    expect(free).toEqual([]);
    expect(inUse.map((c) => c.id)).toEqual(['c1', 'c2']);
  });
});

describe('eventsChangeBoard', () => {
  it('reloads on any court change', () => {
    expect(eventsChangeBoard([{ type: 'courtUpdated', tournamentId: 't1', courtId: 'c1', court: court('c1') } as never], board())).toBe(true);
  });

  it('does not reload for a point on a live match', () => {
    const point = { type: 'matchUpdated', matchId: 'live', match: apiMatch('live', { status: 'in_progress', courtId: 'c1', version: 5 }) };
    expect(eventsChangeBoard([point as never], board())).toBe(false);
  });

  it('reloads when a match starts, finishes, moves or is called', () => {
    const finish = { type: 'matchUpdated', matchId: 'live', match: apiMatch('live', { status: 'completed', courtId: 'c1' }) };
    const start = { type: 'matchUpdated', matchId: 'deck', match: apiMatch('deck', { status: 'in_progress', courtId: 'c1', calledCourtId: null }) };
    const called = { type: 'matchUpdated', matchId: 'w1', match: apiMatch('w1', { calledCourtId: 'c2' }) };
    const fresh = { type: 'matchUpdated', matchId: 'new', match: apiMatch('new') };
    for (const event of [finish, start, called, fresh]) expect(eventsChangeBoard([event as never], board())).toBe(true);
  });

  it('never reloads for points on a courtless live match the board does not show', () => {
    const seen = new Map();
    for (let v = 3; v < 8; v += 1) {
      const point = { type: 'matchUpdated', matchId: 'other', match: apiMatch('other', { status: 'in_progress', courtId: null, version: v }) };
      expect(eventsChangeBoard([point as never], board(), seen)).toBe(false);
    }
  });

  it('an unshown queued match reloads once when it enters scope, not on later score-only updates', () => {
    const seen = new Map();
    const queued = (v: number) => ({ type: 'matchUpdated', matchId: 'far', match: apiMatch('far', { status: 'scheduled', version: v }) });
    expect(eventsChangeBoard([queued(1) as never], board(), seen)).toBe(true);
    expect(eventsChangeBoard([queued(2) as never], board(), seen)).toBe(false);
    expect(eventsChangeBoard([queued(3) as never], board(), seen)).toBe(false);
  });

  it('an unshown match reloads when it gains a court or a call', () => {
    const seen = new Map([['far', { status: 'in_progress', courtId: null, calledCourtId: null }]]);
    const onCourt = { type: 'matchUpdated', matchId: 'far', match: apiMatch('far', { status: 'in_progress', courtId: 'c2' }) };
    expect(eventsChangeBoard([onCourt as never], board(), seen)).toBe(true);
    expect(eventsChangeBoard([onCourt as never], board(), seen)).toBe(false);
    const called = { type: 'matchUpdated', matchId: 'x', match: apiMatch('x', { status: 'completed', calledCourtId: 'c2' }) };
    expect(eventsChangeBoard([called as never], board(), seen)).toBe(true);
  });

  it('ignores standings', () => {
    expect(eventsChangeBoard([{ type: 'standingsUpdated' } as never], board())).toBe(false);
  });
});

describe('floorErrorText', () => {
  it('names the 412, the 403 and server blockers', () => {
    expect(floorErrorText(new CourtChangedError(), 'x')).toBe(COURT_CHANGED_MESSAGE);
    expect(floorErrorText(new ApiError(403, { status: 403 }), 'x')).toBe('Only an organizer can override this.');
    const conflict = new ApiError(409, { status: 409, title: 'Conflict', blockers: [{ code: 'PLAYER_BUSY', soft: false, personName: 'Pat', courtName: 'Court 2' }] } as never);
    expect(floorErrorText(conflict, 'x')).toBe('Pat is on Court 2');
    expect(floorErrorText('nope', 'Fallback')).toBe('Fallback');
  });
});

describe('useCourtBoard', () => {
  let api: UseCourtBoard;
  const ready = ref(false);

  const mountHost = () =>
    mount(
      defineComponent({
        setup() {
          api = useCourtBoard(ref('t1'), ready);
          return () => h('div');
        },
      }),
    );

  beforeEach(() => {
    vi.useFakeTimers();
    setActivePinia(createPinia());
    deps.handlers.clear();
    deps.toasts.length = 0;
    deps.board = board();
    deps.loadBoard.mockReset().mockResolvedValue(null);
    ready.value = false;
  });
  afterEach(() => vi.useRealTimers());

  it('waits for the floor repair, then loads and subscribes', async () => {
    const wrapper = mountHost();
    expect(deps.loadBoard).not.toHaveBeenCalled();
    ready.value = true;
    await vi.advanceTimersByTimeAsync(0);
    expect(deps.loadBoard).toHaveBeenCalledWith('t1');
    expect(deps.handlers.has('tournament/t1')).toBe(true);
    wrapper.unmount();
    expect(deps.handlers.has('tournament/t1')).toBe(false);
  });

  it('debounces reloads from a burst of court changes', async () => {
    mountHost();
    ready.value = true;
    await vi.advanceTimersByTimeAsync(0);
    deps.loadBoard.mockClear();
    const handlers = deps.handlers.get('tournament/t1') as Handlers;
    for (let i = 0; i < 3; i += 1) handlers.onEvents([{ type: 'courtUpdated', court: court('c1') }]);
    await vi.advanceTimersByTimeAsync(BOARD_RELOAD_DEBOUNCE_MS - 1);
    expect(deps.loadBoard).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(deps.loadBoard).toHaveBeenCalledTimes(1);
  });

  it('exposes callable courts (open, nothing on deck) and the no-blocker count', () => {
    mountHost();
    expect(api.callableCourts.value.map((c) => c.id)).toEqual(['c2']);
    expect(api.readyCount.value).toBe(1);
  });

  it('a refused call shows the readable text as a warning', async () => {
    mountHost();
    await expect(api.callMatch('c2', 'w1')).resolves.toBe(false);
    expect(deps.toasts).toEqual([['warning', COURT_CHANGED_MESSAGE]]);
  });
});
