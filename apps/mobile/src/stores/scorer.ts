// Scorer store: the score pad's data. Every rally tap goes through the shared ScoreOutbox from
// packages/api-client (durable IndexedDB queue, strict per-match seq, Idempotency-Key per tap, replay on reconnect
// and foreground, 409 -> rebase), exactly as in the web app. Game close, start and walkover are If-Match commands
// sent only when the match's queue is empty, so they always apply after the points they depend on.
//
// Issue #238 (web): a rejected queued point could switch the screen to another match. Here the outbox listener
// only updates the server copy of the match it names and never changes which match is open.
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import {
  applyPendingEvents,
  defaultOutboxStorage,
  matchChannel,
  RealtimeClient,
  ScoreOutbox,
  type OutboxEvent,
  type SendOutcome,
} from '@courtmastr/api-client';
import { useSessionStore } from './session';
import { api, ApiError, call, getAccessToken, ifMatch, isApiError, newIdempotencyKey, type Schema } from '../services/api';
import { wsUrl } from '../services/config';
import { nextGameAnchor, reconcileRallies, serveState, type EarlyEndOutcome, type ServeAnchor, type ServeState } from '@courtmastr/domain';
import { buildPadView, checkTap, reachedDecidingInterval, type PadView, type Side } from '../logic/scorePad';
import { syncChip, type SyncChip } from '../logic/syncState';
import { buzz, tick } from '../native/device';

type Match = Schema<'Match'>;
type Court = Schema<'Court'>;
type WalkoverReason = Schema<'WalkoverRequest'>['reason'];

/** Thrown when the device has no usable credential for the tournament: ask for the PIN again. */
export class PinRequiredError extends Error {
  constructor(readonly tournamentId: string) {
    super('Enter the scorer PIN again to continue.');
    this.name = 'PinRequiredError';
  }
}

export interface TapOutcome {
  readonly accepted: boolean;
  readonly reason?: string;
  /** The tap reached the deciding game's interval: prompt to change ends. */
  readonly changeEnds?: boolean;
  /** The game is now decided: prompt "Game to X?". */
  readonly gameDecided?: boolean;
}

/** A finalising command refused because the match changed (412): never resubmitted (spec 04). */
export const STALE_MATCH_MESSAGE = 'This match changed. Check the score.';

const problemField = (err: unknown, field: string): unknown => (isApiError(err) ? err.problem?.[field] : undefined);

export const useScorerStore = defineStore('scorer', () => {
  const session = useSessionStore();

  const serverMatches = ref<Record<string, Match>>({});
  const courts = ref<Court[]>([]);
  const activeTournamentId = ref<string | null>(null);
  const activeMatchId = ref<string | null>(null);
  const swapped = ref<Record<string, boolean>>({});
  /** Sides scored on this device, newest last, for one-tap undo. */
  const history = ref<Record<string, Side[]>>({});
  /** Where serving is known from, per match: the game and its anchor (first server, or a server chosen mid-game). */
  const serveAnchors = ref<Record<string, { gameNumber: number; anchor: ServeAnchor }>>({});
  const queueVersion = ref(0);
  const authPaused = ref(false);
  const online = ref(typeof navigator === 'undefined' ? true : navigator.onLine);
  /** "Score changed on another device": shown once on the pad, then cleared. */
  const notice = ref<string | null>(null);
  const busy = ref(false);

  // --- Transport ---

  const sendPoint = async (event: OutboxEvent): Promise<SendOutcome> => {
    const headers = await session.headersFor(event.tournamentId);
    if (!headers) return { kind: 'unauthorized', message: 'Scorer session expired' };
    try {
      const result = await call(
        api.POST('/tournaments/{tournamentId}/matches/{matchId}/points', {
          params: { path: { tournamentId: event.tournamentId, matchId: event.matchId }, header: { 'Idempotency-Key': event.eventId } },
          headers,
          body: { seq: event.seq, side: event.side, delta: event.delta, gameNumber: event.gameNumber },
        }),
      );
      return { kind: 'applied', match: result.match };
    } catch (err) {
      if (!isApiError(err)) return { kind: 'retry', message: err instanceof Error ? err.message : 'Network error' };
      if (err.isTransient) return { kind: 'retry', message: err.userMessage };
      if (err.status === 401) return { kind: 'unauthorized', message: err.userMessage };
      if (err.status === 409 && err.code === 'MATCH_FINAL') return { kind: 'final', message: err.userMessage };
      if (err.status === 409 && (err.code === 'SEQ_CONFLICT' || err.code === 'GAME_MISMATCH')) {
        const lastSeq = problemField(err, 'lastSeq');
        return {
          kind: 'conflict',
          code: err.code,
          message: err.userMessage,
          match: problemField(err, 'match') as Match | undefined,
          lastSeq: typeof lastSeq === 'number' ? lastSeq : undefined,
        };
      }
      return { kind: 'rejected', code: err.code, message: err.userMessage };
    }
  };

  /** Display fields that command answers and realtime events may leave out; kept from the last full read. */
  const DISPLAY_FIELDS = ['participant1Name', 'participant2Name', 'courtName', 'categoryName', 'scoringConfig'] as const;

  const putServer = (match: Match): void => {
    const held = serverMatches.value[match.id];
    if (held && typeof held.version === 'number' && held.version > match.version) return;
    const merged: Match = { ...match };
    if (held) {
      for (const field of DISPLAY_FIELDS) {
        if (merged[field] === undefined || merged[field] === null) Object.assign(merged, { [field]: held[field] });
      }
    }
    serverMatches.value = { ...serverMatches.value, [match.id]: merged };
  };

  const outbox = new ScoreOutbox({
    storage: defaultOutboxStorage(),
    send: sendPoint,
    newEventId: newIdempotencyKey,
    listener: {
      onApplied: (_event, match) => putServer(match),
      onRebase: (matchId, info) => {
        if (info.match) putServer(info.match);
        history.value = { ...history.value, [matchId]: [] };
        notice.value = `Score changed on another device. ${info.dropped} point${info.dropped === 1 ? '' : 's'} from this phone not applied.`;
        void buzz('warning');
        const held = serverMatches.value[matchId];
        if (held) void loadMatch(held.tournamentId, matchId).catch(() => undefined);
      },
      onRejected: (event, info) => {
        history.value = { ...history.value, [event.matchId]: [] };
        notice.value = info.code === 'MATCH_FINAL' ? 'This match is already final. The point was not recorded.' : `Point not recorded: ${info.message}`;
        void buzz('error');
        void loadMatch(event.tournamentId, event.matchId).catch(() => undefined);
      },
      onAuthRequired: () => {
        authPaused.value = true;
      },
      onChange: () => {
        queueVersion.value += 1;
      },
    },
  });

  let started = false;
  const ensureStarted = (): void => {
    if (started) return;
    started = true;
    outbox.start();
    if (typeof window !== 'undefined') {
      window.addEventListener('online', () => {
        online.value = true;
        realtime.wake();
      });
      window.addEventListener('offline', () => {
        online.value = false;
      });
    }
  };

  const realtime = new RealtimeClient({
    url: wsUrl,
    getToken: async () => (activeTournamentId.value ? session.pinTokenFor(activeTournamentId.value) : null) ?? (await getAccessToken()),
    logger: { warn: (message, details) => console.warn(`[realtime] ${message}`, details) },
  });
  let unsubscribe: (() => void) | null = null;

  const watch = (tournamentId: string, matchId: string): void => {
    unsubscribe?.();
    unsubscribe = realtime.subscribe(matchChannel(tournamentId, matchId), {
      onEvents: (events) => {
        for (const e of events) if (e.type === 'matchUpdated') putServer(e.match);
      },
      onResync: () => {
        void loadMatch(tournamentId, matchId).catch(() => undefined);
      },
    });
  };

  // --- Reads ---

  const headers = async (tournamentId: string): Promise<Record<string, string>> => {
    const h = await session.headersFor(tournamentId);
    if (!h) throw new PinRequiredError(tournamentId);
    return h;
  };

  const loadCourts = async (tournamentId: string): Promise<Court[]> => {
    ensureStarted();
    const page = await call(api.GET('/tournaments/{tournamentId}/courts', { params: { path: { tournamentId }, query: { limit: 100 } }, headers: await headers(tournamentId) }));
    courts.value = [...page.items].sort((a, b) => a.number - b.number);
    return courts.value;
  };

  const loadMatch = async (tournamentId: string, matchId: string): Promise<Match> => {
    ensureStarted();
    const match = await call(api.GET('/tournaments/{tournamentId}/matches/{matchId}', { params: { path: { tournamentId, matchId } }, headers: await headers(tournamentId) }));
    // A fetched match is authoritative: replace even an equal version (the realtime copy may be partial).
    serverMatches.value = { ...serverMatches.value, [match.id]: match };
    return match;
  };

  /** The match a court should be scoring now: its current match, else the first ready or scheduled one. */
  const matchForCourt = async (tournamentId: string, courtId: string): Promise<string | null> => {
    const h = await headers(tournamentId);
    const court = await call(api.GET('/tournaments/{tournamentId}/courts/{courtId}', { params: { path: { tournamentId, courtId } }, headers: h }));
    if (court.currentMatchId) return court.currentMatchId;
    for (const status of ['in_progress', 'ready', 'scheduled'] as const) {
      const page = await call(
        api.GET('/tournaments/{tournamentId}/courts/{courtId}/matches', { params: { path: { tournamentId, courtId }, query: { status, limit: 10 } }, headers: h }),
      );
      const first = page.items.find((m) => m.participant1Id && m.participant2Id);
      if (first) return first.id;
    }
    return null;
  };

  /** Opens a match on the pad. */
  const open = async (tournamentId: string, matchId: string): Promise<void> => {
    activeTournamentId.value = tournamentId;
    activeMatchId.value = matchId;
    notice.value = null;
    if (!serverMatches.value[matchId]) await loadMatch(tournamentId, matchId);
    else void loadMatch(tournamentId, matchId).catch(() => undefined);
    watch(tournamentId, matchId);
  };

  const close = (): void => {
    unsubscribe?.();
    unsubscribe = null;
    activeMatchId.value = null;
  };

  // --- Derived ---

  const displayMatch = computed<Match | null>(() => {
    void queueVersion.value;
    const id = activeMatchId.value;
    const server = id ? serverMatches.value[id] : undefined;
    if (!server) return null;
    const pending = outbox.pending(server.id);
    const withPending = pending.length > 0 ? applyPendingEvents(server, pending) : server;
    // A PIN scorer cannot read the tournament: fall back to the session's default scoring.
    if (!withPending.scoringConfig) {
      const fallback = session.scoringFor(server.tournamentId);
      if (fallback) return { ...withPending, scoringConfig: fallback };
    }
    return withPending;
  });

  const view = computed<PadView | null>(() => (displayMatch.value ? buildPadView(displayMatch.value, swapped.value[displayMatch.value.id] ?? false) : null));

  /** Who serves from which court (#280), from the anchor and this phone's rallies; null when not known. */
  const serve = computed<ServeState | null>(() => {
    const match = displayMatch.value;
    if (!match || match.status !== 'in_progress') return null;
    const game = match.scores.find((g) => !g.isComplete);
    const entry = serveAnchors.value[match.id];
    if (!game || !entry || entry.gameNumber !== game.gameNumber) return null;
    const rallies = reconcileRallies(entry.anchor, history.value[match.id] ?? [], game.score1, game.score2);
    return rallies ? serveState(entry.anchor, rallies) : null;
  });

  /** Records who serves now (before the first serve, or when this phone joined mid-game). */
  const setServer = (server: Side, serverPlayer: 0 | 1 = 0): void => {
    const match = displayMatch.value;
    if (!match) return;
    const game = match.scores.find((g) => !g.isComplete);
    const score1 = game?.score1 ?? 0;
    const score2 = game?.score2 ?? 0;
    serveAnchors.value = { ...serveAnchors.value, [match.id]: { gameNumber: game?.gameNumber ?? 1, anchor: { score1, score2, server, serverPlayer } } };
    history.value = { ...history.value, [match.id]: [] };
  };

  const pending = computed(() => {
    void queueVersion.value;
    return activeMatchId.value ? outbox.pendingCount(activeMatchId.value) : 0;
  });

  const chip = computed<SyncChip>(() => syncChip({ pending: pending.value, authPaused: authPaused.value, online: online.value }));

  const canUndo = computed(() => (activeMatchId.value ? (history.value[activeMatchId.value]?.length ?? 0) > 0 : false));

  // --- Commands ---

  const tap = async (side: Side, delta: 1 | -1 = 1): Promise<TapOutcome> => {
    const before = displayMatch.value;
    const server = activeMatchId.value ? serverMatches.value[activeMatchId.value] : undefined;
    if (!before || !server) return { accepted: false, reason: 'No match open.' };
    const check = checkTap(before, side, delta);
    if (!check.ok) {
      void buzz('warning');
      return { accepted: false, reason: check.reason };
    }
    const game = before.scores.find((g) => !g.isComplete);
    if (!game) return { accepted: false, reason: 'No game in progress.' };
    void tick();
    await outbox.enqueue({ tournamentId: server.tournamentId, matchId: server.id, lastSeq: server.lastSeq ?? 0, gameNumber: game.gameNumber, side, delta });
    const list = history.value[server.id] ?? [];
    history.value = { ...history.value, [server.id]: delta === 1 ? [...list, side] : list.slice(0, -1) };
    const after = displayMatch.value;
    if (!after) return { accepted: true };
    const decided = buildPadView(after).gameDecided !== null;
    if (decided) void buzz('success');
    return { accepted: true, changeEnds: delta === 1 && reachedDecidingInterval(before, after), gameDecided: decided };
  };

  /** Undoes the last point this device scored (or the given side's last point). */
  const undo = async (side?: Side): Promise<TapOutcome> => {
    const id = activeMatchId.value;
    const target = side ?? (id ? history.value[id]?.[history.value[id].length - 1] : undefined);
    if (!target) return { accepted: false, reason: 'Nothing to undo on this phone.' };
    return tap(target, -1);
  };

  const swapEnds = (): void => {
    const id = activeMatchId.value;
    if (id) swapped.value = { ...swapped.value, [id]: !swapped.value[id] };
  };

  /** Waits (briefly) for the match's queued taps to reach the server before an If-Match command. */
  const drain = async (matchId: string, timeoutMs = 8000): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;
    await outbox.flush(matchId);
    while (outbox.pendingCount(matchId) > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250));
      await outbox.flush(matchId);
    }
    return outbox.pendingCount(matchId) === 0;
  };

  /**
   * Runs an If-Match command with the held version; a 412 refetches once and retries. A finalising command
   * (`retry: false`, spec 04) never resubmits: it reloads the match and asks the scorer to check the score.
   */
  const versioned = async <T>(run: (version: number, h: Record<string, string>) => Promise<T>, { retry = true }: { retry?: boolean } = {}): Promise<T> => {
    const id = activeMatchId.value;
    const tournamentId = activeTournamentId.value;
    if (!id || !tournamentId) throw new Error('No match open.');
    if (!(await drain(id))) throw new ApiError(0, { detail: 'Points are still saving. Wait for the chip to show Synced, then try again.' });
    const h = await headers(tournamentId);
    busy.value = true;
    try {
      const held = serverMatches.value[id] ?? (await loadMatch(tournamentId, id));
      try {
        return await run(held.version, h);
      } catch (err) {
        if (!isApiError(err) || err.status !== 412) throw err;
        const fresh = await loadMatch(tournamentId, id);
        if (!retry) throw new ApiError(412, { status: 412, code: 'MATCH_CHANGED', title: 'Match changed', detail: STALE_MATCH_MESSAGE });
        return await run(fresh.version, h);
      }
    } finally {
      busy.value = false;
    }
  };

  const start = async (firstServer?: { side: Side; player: 0 | 1 }): Promise<void> => {
    const tournamentId = activeTournamentId.value;
    const matchId = activeMatchId.value;
    if (!tournamentId || !matchId) return;
    const match = await versioned((version, h) =>
      call(
        api.POST('/tournaments/{tournamentId}/matches/{matchId}/start', {
          params: { path: { tournamentId, matchId }, header: { 'If-Match': ifMatch(version), 'Idempotency-Key': newIdempotencyKey() } },
          headers: h,
          body: {},
        }),
      ),
    );
    putServer(match);
    if (firstServer) setServer(firstServer.side, firstServer.player);
  };

  /** Closes the current game (the server re-validates it). Returns whether that also completed the match. */
  const closeGame = async (): Promise<{ matchCompleted: boolean }> => {
    const tournamentId = activeTournamentId.value;
    const matchId = activeMatchId.value;
    const game = displayMatch.value?.scores.find((g) => !g.isComplete);
    if (!tournamentId || !matchId || !game) return { matchCompleted: false };
    const finalServe = serve.value;
    const gameWinner: Side = game.score1 > game.score2 ? 'participant1' : 'participant2';
    const result = await versioned((version, h) =>
      call(
        api.POST('/tournaments/{tournamentId}/matches/{matchId}/games/complete', {
          params: { path: { tournamentId, matchId }, header: { 'If-Match': ifMatch(version), 'Idempotency-Key': newIdempotencyKey() } },
          headers: h,
          body: { gameNumber: game.gameNumber },
        }),
      ),
    { retry: false });
    putServer(result.match);
    history.value = { ...history.value, [matchId]: [] };
    // The game winner serves first in the next game, from the right court.
    if (finalServe && !result.matchCompleted) {
      serveAnchors.value = { ...serveAnchors.value, [matchId]: { gameNumber: game.gameNumber + 1, anchor: nextGameAnchor(finalServe, gameWinner) } };
    }
    return { matchCompleted: result.matchCompleted };
  };

  /** Ends the match early (#281): a walkover before play, a retirement (scores kept) once a point was scored. */
  const walkover = async (winner: Side, reason: WalkoverReason, outcome: EarlyEndOutcome = 'walkover'): Promise<void> => {
    const tournamentId = activeTournamentId.value;
    const matchId = activeMatchId.value;
    const match = displayMatch.value;
    const winnerId = winner === 'participant1' ? match?.participant1Id : match?.participant2Id;
    if (!tournamentId || !matchId || !winnerId) return;
    const result = await versioned((version, h) =>
      call(
        api.POST('/tournaments/{tournamentId}/matches/{matchId}/walkover', {
          params: { path: { tournamentId, matchId }, header: { 'If-Match': ifMatch(version), 'Idempotency-Key': newIdempotencyKey() } },
          headers: h,
          body: { winnerId, reason, outcome },
        }),
      ),
    { retry: false });
    putServer(result.match);
  };

  /** After a PIN re-entry or sign-in: send the queued taps. */
  const resume = (): void => {
    authPaused.value = false;
    outbox.resume();
  };

  const clearNotice = (): void => {
    notice.value = null;
  };

  return {
    serverMatches,
    courts,
    activeTournamentId,
    activeMatchId,
    authPaused,
    online,
    notice,
    busy,
    displayMatch,
    view,
    pending,
    chip,
    canUndo,
    serve,
    setServer,
    loadCourts,
    loadMatch,
    matchForCourt,
    open,
    close,
    tap,
    undo,
    swapEnds,
    start,
    closeGame,
    walkover,
    resume,
    clearNotice,
  };
});
