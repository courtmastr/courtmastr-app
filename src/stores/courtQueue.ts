// Court Queue Store - court assignment and the match queue over the API (E8, ARCH-06).
// The server claims courts with a conditional write (COR-06), checks the assignment blockers and releases courts in
// the same transaction as the match change; this store only sends commands and feeds the answers to the match store.
import { defineStore } from 'pinia';
import { ref } from 'vue';
import { useMatchStore } from '@/stores/matches';
import { useTournamentStore } from '@/stores/tournaments';
import { useScoringStore } from '@/stores/scoring';
import { api, call, newIdempotencyKey, type Schema } from '@/services/api';
import { mapCourt } from '@/services/apiMappers';
import { authHeadersFor, ifMatch, isStaleVersion, withMatchVersion } from '@/stores/matchApiSupport';
import type { Match } from '@/types';
import { logger } from '@/utils/logger';


export interface AssignCourtOptions {
  /** Legacy name for `force` used by the assign dialog. */
  ignoreCheckInGate?: boolean;
  /** Override soft blockers (rest time, not checked in). Organizer only, needs `overrideReason`; audited by the server. A player or court that is busy is never overridable. */
  force?: boolean;
  /** Why the organizer overrides (required with an override; recorded in the audit). */
  overrideReason?: string;
  /** Auto-assign: a lost race (409, 412) is a normal skip, not an error to log. */
  quietConflicts?: boolean;
}

/** Shown when a call command met a court or match that changed since the board was read (412). */
export const COURT_CHANGED_MESSAGE = 'This court changed. Check and try again.';

/** A Call to Court command was refused because the match changed; the board was reloaded, nothing was retried. */
export class CourtChangedError extends Error {
  constructor() {
    super(COURT_CHANGED_MESSAGE);
    this.name = 'CourtChangedError';
  }
}

export interface UnscheduleOptions {
  /** Kept for callers; the server decides what a reset clears. */
  clearInProgressState?: boolean;
  returnStatus?: 'scheduled' | 'ready';
}


export const useCourtQueueStore = defineStore('courtQueue', () => {
  const matchStore = useMatchStore();
  const busy = ref<Record<string, boolean>>({});
  const board = ref<Schema<'CourtBoard'> | null>(null);
  const boardTournamentId = ref<string | null>(null);
  const boardLoading = ref(false);
  const boardError = ref<string | null>(null);
  let boardInFlight: { tournamentId: string; promise: Promise<Schema<'CourtBoard'> | null> } | null = null;

  const track = async <T>(matchId: string, run: () => Promise<T>): Promise<T> => {
    busy.value = { ...busy.value, [matchId]: true };
    try {
      return await run();
    } finally {
      const next = { ...busy.value };
      delete next[matchId];
      busy.value = next;
    }
  };

  const applyCourt = (court: Schema<'Court'>): void => {
    const tournamentStore = useTournamentStore();
    const mapped = mapCourt(court);
    const index = tournamentStore.courts.findIndex((c) => c.id === mapped.id);
    if (index >= 0) tournamentStore.courts.splice(index, 1, mapped);
  };

  /** Puts a match on a court. `force` (or the legacy `ignoreCheckInGate`) with `overrideReason` overrides soft blockers. */
  async function assignMatchToCourt(
    tournamentId: string,
    matchId: string,
    courtId: string,
    _categoryId?: string,
    _levelId?: string,
    options: AssignCourtOptions = {},
  ): Promise<void> {
    const force = options.force === true || options.ignoreCheckInGate === true;
    await track(matchId, () =>
      withMatchVersion(
        tournamentId,
        matchId,
        (req) =>
          call(
            api.PUT('/tournaments/{tournamentId}/matches/{matchId}/court-assignment', {
              params: { path: { tournamentId, matchId }, header: req.header },
              headers: req.headers,
              body: { courtId, force, ...(force && options.overrideReason ? { overrideReason: options.overrideReason } : {}) },
            }),
            { toast: false, ...(options.quietConflicts ? { quietStatuses: [409, 412] } : {}) },
          ),
        (result) => {
          applyCourt(result.court);
          return result.match;
        },
      ),
    );
  }

  /** Takes a match that has not started off its court; it goes back to the queue. */
  async function unassignMatchCourt(tournamentId: string, matchId: string): Promise<void> {
    await track(matchId, () =>
      withMatchVersion(
        tournamentId,
        matchId,
        (req) =>
          call(api.DELETE('/tournaments/{tournamentId}/matches/{matchId}/court-assignment', { params: { path: { tournamentId, matchId }, header: req.header }, headers: req.headers }), {
            toast: 'Failed to unassign court',
          }),
        (match) => match,
      ),
    );
  }

  /** Puts the match on its planned court (status ready). */
  async function markMatchReady(tournamentId: string, matchId: string, _categoryId?: string, _levelId?: string): Promise<void> {
    await track(matchId, () =>
      withMatchVersion(
        tournamentId,
        matchId,
        (req) =>
          call(api.POST('/tournaments/{tournamentId}/matches/{matchId}/ready', { params: { path: { tournamentId, matchId }, header: req.header }, headers: req.headers }), {
            toast: 'Failed to mark match ready',
          }),
        (match) => match,
      ),
    );
  }

  /** Clears a match's planned time and court; a match on a court that has not started is unassigned first. */
  async function unscheduleMatch(
    tournamentId: string,
    matchId: string,
    _categoryId?: string,
    _releaseCourtId?: string,
    _levelId?: string,
    _options: UnscheduleOptions = {},
  ): Promise<void> {
    const held = matchStore.serverMatch(matchId) ?? matchStore.findMatch(matchId);
    if (held?.courtId && (held.status === 'ready' || held.status === 'scheduled')) {
      await unassignMatchCourt(tournamentId, matchId);
    }
    await track(matchId, () =>
      withMatchVersion(
        tournamentId,
        matchId,
        (req) =>
          call(api.DELETE('/tournaments/{tournamentId}/matches/{matchId}/schedule', { params: { path: { tournamentId, matchId }, header: req.header }, headers: req.headers }), {
            toast: 'Failed to unschedule match',
          }),
        (match) => match,
      ),
    );
  }

  /** The next queued match (scheduled, no court), across categories unless one is given. */
  async function getNextQueuedMatch(tournamentId: string, categoryId?: string): Promise<Match | null> {
    const page = await call(
      api.GET('/tournaments/{tournamentId}/matches', {
        params: { path: { tournamentId }, query: { queued: true, limit: 1, ...(categoryId ? { categoryId } : {}) } },
        headers: authHeadersFor(tournamentId),
      }),
      { toast: 'Failed to load the match queue' },
    );
    const next = page.items[0];
    return next ? matchStore.applyServerMatch(next) : null;
  }

  /** The court board: each court's current and on-deck match, and what blocks each waiting match (slice 2a). */
  async function fetchCourtBoard(tournamentId: string): Promise<Schema<'CourtBoard'>> {
    return call(
      api.GET('/tournaments/{tournamentId}/court-board', {
        params: { path: { tournamentId } },
        headers: authHeadersFor(tournamentId),
      }),
      { toast: false },
    );
  }

  let boardQueued: { tournamentId: string; promise: Promise<Schema<'CourtBoard'> | null> } | null = null;

  const startBoardLoad = (tournamentId: string): Promise<Schema<'CourtBoard'> | null> => {
    if (boardTournamentId.value !== tournamentId) board.value = null;
    boardTournamentId.value = tournamentId;
    boardLoading.value = true;
    const promise = fetchCourtBoard(tournamentId)
      .then((loaded) => {
        if (boardTournamentId.value === tournamentId) {
          board.value = loaded;
          boardError.value = null;
        }
        return loaded;
      })
      .catch((err: unknown) => {
        logger.error('Error loading the court board:', err);
        if (boardTournamentId.value === tournamentId) boardError.value = 'Could not load the courts. Retrying on the next change.';
        return null;
      })
      .finally(() => {
        if (boardInFlight?.promise === promise) boardInFlight = null;
        if (!boardInFlight) boardLoading.value = false;
      });
    boardInFlight = { tournamentId, promise };
    return promise;
  };

  /**
   * Loads the court board into `board`. Never throws. A load already in flight for the same tournament is joined,
   * unless `fresh` is set: after a write the board must be read after it, so a fresh load waits for the one in
   * flight and then sends a new request (fresh loads asked for meanwhile share that one queued request).
   */
  function loadBoard(tournamentId: string, options: { fresh?: boolean } = {}): Promise<Schema<'CourtBoard'> | null> {
    const inFlight = boardInFlight?.tournamentId === tournamentId ? boardInFlight : null;
    if (!inFlight) return startBoardLoad(tournamentId);
    if (!options.fresh) return inFlight.promise;
    if (boardQueued?.tournamentId === tournamentId) return boardQueued.promise;
    const queued = {
      tournamentId,
      promise: inFlight.promise.then(() => {
        if (boardQueued === queued) boardQueued = null;
        return startBoardLoad(tournamentId);
      }),
    };
    boardQueued = queued;
    return queued.promise;
  }

  /** The match version to send in If-Match: the newest the board or the match store holds, else a fresh read. */
  const matchVersion = async (tournamentId: string, matchId: string): Promise<number> => {
    const fromBoard = [
      ...(board.value?.waiting.map((w) => w.match) ?? []),
      ...(board.value?.courts.flatMap((c) => [c.currentMatch, c.onDeckMatch]) ?? []),
    ].find((m) => m?.id === matchId)?.version;
    const held = matchStore.serverMatch(matchId)?.version;
    const known = [fromBoard, held].filter((v): v is number => typeof v === 'number');
    if (known.length > 0) return Math.max(...known);
    await matchStore.fetchMatch(tournamentId, matchId, undefined, undefined, { fresh: true });
    const fetched = matchStore.serverMatch(matchId)?.version;
    if (typeof fetched !== 'number') throw new Error('Match not found');
    return fetched;
  };

  /**
   * Runs one Call to Court command with the version held. A 412 reloads the board and throws CourtChangedError:
   * staff check the court again, nothing is retried silently. The answer's court and match are applied, then the
   * board is reloaded.
   */
  const callCommand = async (
    tournamentId: string,
    matchId: string,
    send: (header: { 'If-Match': string; 'Idempotency-Key': string }, headers: Record<string, string>) => Promise<Schema<'CourtCallResult'>>,
  ): Promise<Schema<'CourtCallResult'>> =>
    track(matchId, async () => {
      const headers = authHeadersFor(tournamentId);
      const version = await matchVersion(tournamentId, matchId);
      let result: Schema<'CourtCallResult'>;
      try {
        result = await send({ 'If-Match': ifMatch(version), 'Idempotency-Key': newIdempotencyKey() }, headers);
      } catch (err) {
        if (isStaleVersion(err)) {
          await loadBoard(tournamentId, { fresh: true });
          throw new CourtChangedError();
        }
        throw err;
      }
      applyCourt(result.court);
      matchStore.applyServerMatch(result.match);
      await loadBoard(tournamentId, { fresh: true });
      return result;
    });

  /** Calls a waiting match to a court as next up. `overrideReason` lifts soft blockers (organizer only). */
  async function callToCourt(tournamentId: string, courtId: string, matchId: string, overrideReason?: string): Promise<Schema<'CourtCallResult'>> {
    return callCommand(tournamentId, matchId, (header, headers) =>
      call(
        api.POST('/tournaments/{tournamentId}/courts/{courtId}/call', {
          params: { path: { tournamentId, courtId }, header },
          headers,
          body: { matchId, ...(overrideReason ? { override: { reason: overrideReason } } : {}) },
        }),
        { toast: false },
      ),
    );
  }

  /** Replaces the on-deck match of a court with `matchId` in one step. */
  async function replaceCall(tournamentId: string, courtId: string, matchId: string, overrideReason?: string): Promise<Schema<'CourtCallResult'>> {
    return callCommand(tournamentId, matchId, (header, headers) =>
      call(
        api.PUT('/tournaments/{tournamentId}/courts/{courtId}/call', {
          params: { path: { tournamentId, courtId }, header },
          headers,
          body: { matchId, ...(overrideReason ? { override: { reason: overrideReason } } : {}) },
        }),
        { toast: false },
      ),
    );
  }

  /** Withdraws the call: the on-deck match goes back to the queue. */
  async function undoCall(tournamentId: string, courtId: string, matchId: string): Promise<Schema<'CourtCallResult'>> {
    return callCommand(tournamentId, matchId, (header, headers) =>
      call(
        api.DELETE('/tournaments/{tournamentId}/courts/{courtId}/call', {
          params: { path: { tournamentId, courtId }, query: { matchId }, header },
          headers,
        }),
        { toast: false },
      ),
    );
  }

  /** Starts a called match on its court (the server runs the blockers again), then reloads the board. */
  async function startCalled(tournamentId: string, matchId: string, courtId: string): Promise<void> {
    await track(matchId, () => useScoringStore().startMatch(tournamentId, matchId, undefined, undefined, courtId));
    await loadBoard(tournamentId, { fresh: true });
  }

  /** Server-side repair of courts held by finished matches and other drift (COR-06). */
  async function checkAndFixConsistency(tournamentId: string): Promise<Schema<'ConsistencyReport'> | null> {
    try {
      const report = await call(
        api.POST('/tournaments/{tournamentId}/matches/consistency-check', {
          params: { path: { tournamentId }, query: { repair: true }, header: { 'Idempotency-Key': newIdempotencyKey() } },
        }),
        { toast: 'Consistency check failed' },
      );
      if (report.fixed > 0) await matchStore.fetchMatches(tournamentId);
      return report;
    } catch (err) {
      logger.error('Error checking match consistency:', err);
      return null;
    }
  }

  const isBusy = (matchId: string): boolean => Boolean(busy.value[matchId]);

  return {
    busy,
    isBusy,
    board,
    boardTournamentId,
    boardLoading,
    boardError,
    loadBoard,
    callToCourt,
    replaceCall,
    undoCall,
    startCalled,
    assignMatchToCourt,
    assignCourt: assignMatchToCourt,
    unassignMatchCourt,
    markMatchReady,
    unscheduleMatch,
    getNextQueuedMatch,
    fetchCourtBoard,
    checkAndFixConsistency,
  };
});
