import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import type { RealtimeEvent, RealtimeSubscription } from '@courtmastr/api-client';
import { ApiError } from '@/services/api';
import * as readModels from '@/services/publicReadModels';
import { makePublicMatch, makePublicTournament, publicFixtures, resetPublicFixtures } from '@tests/fixtures/publicReadModels';

const realtime = vi.hoisted(() => ({ sub: null as RealtimeSubscription | null, closed: 0, created: 0 }));

vi.mock('@/services/publicReadModels', async () => (await import('@tests/fixtures/publicReadModels')).publicReadModelsModule);
vi.mock('@courtmastr/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@courtmastr/api-client')>()),
  RealtimeClient: class {
    constructor() {
      realtime.created += 1;
    }
    subscribe(_channel: string, sub: RealtimeSubscription): () => void {
      realtime.sub = sub;
      return () => undefined;
    }
    close(): void {
      realtime.closed += 1;
    }
  },
}));

type Store = ReturnType<typeof import('@/stores/publicTournament').usePublicTournamentStore>;
let useStore: () => Store;
let HIDDEN_DISCONNECT_MS: number;

const ticket = (): Promise<{ ticket: string; wsUrl: string; expiresAt: string }> =>
  Promise.resolve({ ticket: 'tk', wsUrl: 'wss://ws.test/v1', expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
};
const pushed = (version: number, over: Parameters<typeof makePublicMatch>[0] = {}): RealtimeEvent =>
  ({ type: 'matchUpdated', channel: 'tournament/t1', tournamentId: 't1', matchId: 'm1', version, sentAt: '2026-11-30T10:00:00.000Z', match: makePublicMatch({ version, ...over }) }) as unknown as RealtimeEvent;

beforeAll(async () => {
  vi.stubEnv('VITE_PUBLIC_WS_ENABLED', 'true');
  vi.stubGlobal('WebSocket', class {});
  const mod = await import('@/stores/publicTournament');
  useStore = mod.usePublicTournamentStore;
  HIDDEN_DISCONNECT_MS = mod.HIDDEN_DISCONNECT_MS;
});

beforeEach(() => {
  setActivePinia(createPinia());
  resetPublicFixtures();
  realtime.sub = null;
  realtime.closed = 0;
  realtime.created = 0;
  vi.mocked(readModels.createPublicLiveTicket).mockReset().mockImplementation(ticket as never);
  window.location.hash = '';
});

afterEach(() => {
  vi.useRealTimers();
});

describe('public live scores (spec 01 section 6.2)', () => {
  it('takes no ticket without live scores or a display key', async () => {
    publicFixtures.tournament = makePublicTournament({ liveScores: false });
    const store = useStore();
    await store.open('spring-open');
    await flush();
    expect(readModels.createPublicLiveTicket).not.toHaveBeenCalled();
    store.close();
  });

  it('sends the #dk= display key even without live scores', async () => {
    publicFixtures.tournament = makePublicTournament({ liveScores: false });
    window.location.hash = '#dk=cmdk1_d1.secret';
    const store = useStore();
    await store.open('spring-open');
    await flush();
    expect(readModels.createPublicLiveTicket).toHaveBeenCalledWith('spring-open', 'cmdk1_d1.secret');
    // The key leaves the address bar (share links copy it) but survives a reload of the screen.
    expect(window.location.hash).toBe('');
    store.close();

    setActivePinia(createPinia());
    const reloaded = useStore();
    await reloaded.open('spring-open');
    await flush();
    expect(readModels.createPublicLiveTicket).toHaveBeenLastCalledWith('spring-open', 'cmdk1_d1.secret');
    reloaded.close();
    window.sessionStorage.clear();
  });

  it('patches pushed matches without a refetch, and an older poll never rolls a score back', async () => {
    publicFixtures.tournament = makePublicTournament({ liveScores: true });
    publicFixtures.schedule = { tournamentId: 't1', items: [makePublicMatch({ version: 1 })], nextCursor: null } as never;
    const store = useStore();
    await store.open('spring-open');
    await store.track(['schedule', 'live']);
    await flush();
    expect(realtime.sub).not.toBeNull();
    const schedulePolls = vi.mocked(readModels.fetchPublicSchedule).mock.calls.length;

realtime.sub?.onEvents([pushed(5, { status: 'in_progress', courtId: 'c1', score: '11-3' } as never)]);
expect(store.scheduledMatches[0]).toMatchObject({ version: 5, score: '11-3' });
    expect(store.liveMatches.map((m) => m.id)).toEqual(['m1']);
    expect(vi.mocked(readModels.fetchPublicSchedule).mock.calls.length).toBe(schedulePolls);
    expect(realtime.sub?.since?.()).toBe('2026-11-30T09:59:00.000Z');

    publicFixtures.schedule = { tournamentId: 't1', items: [makePublicMatch({ version: 3, score: '5-3' } as never)], nextCursor: null } as never;
    await store.refresh(['schedule']);
expect(store.scheduledMatches[0]).toMatchObject({ version: 5, score: '11-3' });
    publicFixtures.schedule = { tournamentId: 't1', items: [makePublicMatch({ version: 6, score: '15-3' } as never)], nextCursor: null } as never;
    await store.refresh(['schedule']);
    expect(store.scheduledMatches[0]).toMatchObject({ version: 6, score: '15-3' });
    store.close();
  });

  it('keeps a pushed score on a snapshot-only page until a snapshot poll catches up (dropped live updates)', async () => {
    // /t/:slug tracks only the snapshot. A push also lands in the untracked live list; that copy must not count as
    // "the polls caught up", or a stale CDN snapshot fetched later rolls the score back with nothing to re-apply.
    const snap = (version: number, score: string) => ({
      meta: { tournamentId: 't1', slug: 'spring-open', name: 'Spring Open', startDate: '2026-11-30', endDate: '2026-11-30', pushedAt: '2026-11-30T09:00:00.000Z' },
      categories: [{ id: 'cat-1', name: "Men's Singles", format: 'single_elimination', schedule: [{ id: 'm1', player1: 'Alex Kim', player2: 'Blake Lee', status: 'in_progress', score, version }], pools: [], standings: [] }],
    }) as never;
    const scoreOf = (store: Store): string | undefined => store.snapshot?.categories[0].schedule[0].score;
    publicFixtures.tournament = makePublicTournament({ liveScores: true });
    publicFixtures.snapshot = snap(1, '1-0');
    const store = useStore();
    await store.open('spring-open');
    await store.track(['snapshot', 'participants']);
    await flush();

    realtime.sub?.onEvents([pushed(2, { status: 'in_progress', courtId: 'c1', score: '2-0' } as never)]);
    expect(scoreOf(store)).toBe('2-0');
    // Another model's poll lands (it carries no matches): the held score stays.
    await store.refresh(['participants']);
    // The snapshot poll still returns the stale CDN copy: the pushed score is re-applied.
    await store.refresh(['snapshot']);
    expect(scoreOf(store)).toBe('2-0');
    // The snapshot catches up, and a later stale copy may win again only after that.
    publicFixtures.snapshot = snap(2, '2-0');
    await store.refresh(['snapshot']);
    expect(scoreOf(store)).toBe('2-0');
    publicFixtures.snapshot = snap(3, '3-0');
    await store.refresh(['snapshot']);
    expect(scoreOf(store)).toBe('3-0');
    store.close();
  });

  it('stops asking for a ticket when live scores are off, and retries other failures with backoff', async () => {
    vi.useFakeTimers();
    publicFixtures.tournament = makePublicTournament({ liveScores: true });
    vi.mocked(readModels.createPublicLiveTicket).mockRejectedValue(new ApiError(404, { code: 'LIVE_SCORES_NOT_ENABLED', title: 'Not enabled', status: 404 } as never));
    const store = useStore();
    await store.open('spring-open');
    await flush();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(readModels.createPublicLiveTicket).toHaveBeenCalledTimes(1);
    store.close();

    setActivePinia(createPinia());
    vi.mocked(readModels.createPublicLiveTicket).mockReset().mockRejectedValueOnce(new Error('network')).mockImplementation(ticket as never);
    const again = useStore();
    await again.open('spring-open');
    await flush();
    expect(readModels.createPublicLiveTicket).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(readModels.createPublicLiveTicket).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(readModels.createPublicLiveTicket).toHaveBeenCalledTimes(2);
    await flush();
    expect(realtime.created).toBe(1);
    again.close();
  });

  it('gives the connection back after the tab is hidden for two minutes and reconnects when shown', async () => {
    vi.useFakeTimers();
    publicFixtures.tournament = makePublicTournament({ liveScores: true });
    const store = useStore();
    await store.open('spring-open');
    await flush();
    expect(realtime.created).toBe(1);
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(HIDDEN_DISCONNECT_MS);
    expect(realtime.closed).toBe(1);
    visibility.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    await flush();
    expect(realtime.created).toBe(2);
    store.close();
    visibility.mockRestore();
  });
});
