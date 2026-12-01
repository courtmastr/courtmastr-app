// Scoring Store - every scoring command over the API, for staff and volunteer scorers alike (E8, ARCH-03).
// One path: rally points go through the ScoreOutbox (IndexedDB, per-match seq, Idempotency-Key per tap, replay on
// reconnect and foreground, 409 -> rebase); game and match completion, walkovers, manual scores and corrections
// are If-Match commands the server validates. The server decides game and match completion and advances the
// bracket in the same transaction; nothing here touches bracket data.
import { defineStore } from 'pinia';
import { computed, ref, watch } from 'vue';
import {
  applyPendingEvents,
  defaultOutboxStorage,
  ScoreOutbox,
  type OutboxEvent,
  type OutboxSide,
  type SendOutcome,
} from '@courtmastr/api-client';
import { useAuthStore } from '@/stores/auth';
import { useMatchStore } from '@/stores/matches';
import { useNotificationStore } from '@/stores/notifications';
import { useTournamentStore } from '@/stores/tournaments';
import { useVolunteerAccessStore } from '@/stores/volunteerAccess';
import { api, call, isApiError, newIdempotencyKey, toDate, type Schema } from '@/services/api';
import { authHeadersFor, ifMatch, isStaleVersion, VolunteerSessionExpiredError } from '@/stores/matchApiSupport';
import type { GameScore, Match } from '@/types';
import type { ScoreCorrectionRecord } from '@/types/scoring';
import { getPendingGameCompletion, resolveMatchScoringConfig, type ScoringConfig } from '@courtmastr/domain';
import { logger } from '@/utils/logger';

type ApiMatch = Schema<'Match'>;
type WalkoverReason = Schema<'WalkoverRequest'>['reason'];
type WalkoverOutcome = NonNullable<Schema<'WalkoverRequest'>['outcome']>;

const toGameInputs = (games: GameScore[]): Schema<'GameScoreInput'>[] =>
  games.map((g, index) => ({ gameNumber: g.gameNumber ?? index + 1, score1: g.score1, score2: g.score2 }));

const problemField = (error: unknown, field: string): unknown => {
  if (!isApiError(error) || !error.problem) return undefined;
  return (error.problem as unknown as Record<string, unknown>)[field];
};

/** The game currently being played: the last game that is not complete. */
export const currentGameOf = (match: Pick<Match, 'scores'>): GameScore | undefined => {
  const games = match.scores ?? [];
  const last = games[games.length - 1];
  return last && !last.isComplete ? last : undefined;
};

export const useScoringStore = defineStore('scoring', () => {
  const matchStore = useMatchStore();
  const correctionHistory = ref<ScoreCorrectionRecord[]>([]);
  const loading = ref(false);
  const error = ref<string | null>(null);
  // Set when the API refuses the volunteer session (PIN rotated, expired). The scoring views watch this and
  // ask for the PIN again; queued taps wait in the outbox and replay after resume().
  const sessionExpiredSignal = ref(false);
  // Pending taps per match, for the "N points pending sync" badge and the complete-match gate.
  const pendingByMatch = ref<Record<string, number>>({});
  // Per-tap in-flight guard (UI-02): `${matchId}:${side}:${delta}` while a tap is being persisted.
  const tapsInFlight = ref<Record<string, boolean>>({});
  // Matches with a command (complete game, walkover, ...) in flight.
  const commandsInFlight = ref<Record<string, boolean>>({});

  const toast = (type: 'success' | 'error' | 'warning' | 'info', message: string): void => {
    useNotificationStore().showToast(type, message);
  };

  // --- Outbox ---

  const sendPoint = async (event: OutboxEvent): Promise<SendOutcome> => {
    let headers: Record<string, string>;
    try {
      headers = authHeadersFor(event.tournamentId);
    } catch (err) {
      return { kind: 'unauthorized', message: err instanceof Error ? err.message : 'Session expired' };
    }
    try {
      const result = await call(
        api.POST('/tournaments/{tournamentId}/matches/{matchId}/points', {
          params: { path: { tournamentId: event.tournamentId, matchId: event.matchId }, header: { 'Idempotency-Key': event.eventId } },
          headers,
          body: { seq: event.seq, side: event.side, delta: event.delta, gameNumber: event.gameNumber },
        }),
        { toast: false },
      );
      return { kind: 'applied', match: result.match };
    } catch (err) {
      if (!isApiError(err)) return { kind: 'retry', message: err instanceof Error ? err.message : 'Network error' };
      if (err.kind === 'network' || err.kind === 'server' || err.kind === 'rate_limited') return { kind: 'retry', message: err.userMessage };
      if (err.status === 401) return { kind: 'unauthorized', message: err.userMessage };
      if (err.status === 409 && err.code === 'MATCH_FINAL') return { kind: 'final', message: err.userMessage };
      if (err.status === 409 && (err.code === 'SEQ_CONFLICT' || err.code === 'GAME_MISMATCH')) {
        const match = problemField(err, 'match') as ApiMatch | undefined;
        const lastSeq = problemField(err, 'lastSeq');
        return { kind: 'conflict', code: err.code, message: err.userMessage, match, lastSeq: typeof lastSeq === 'number' ? lastSeq : undefined };
      }
      return { kind: 'rejected', code: err.code, message: err.userMessage };
    }
  };

  const syncPendingCounts = (): void => {
    const counts: Record<string, number> = {};
    for (const match of [matchStore.currentMatch, ...matchStore.matches]) {
      if (!match) continue;
      const n = outbox.pendingCount(match.id);
      if (n > 0) counts[match.id] = n;
    }
    for (const id of Object.keys(pendingByMatch.value)) {
      const n = outbox.pendingCount(id);
      if (n > 0) counts[id] = n;
    }
    pendingByMatch.value = counts;
  };

  const outbox = new ScoreOutbox({
    storage: defaultOutboxStorage(),
    send: sendPoint,
    newEventId: newIdempotencyKey,
    listener: {
      onApplied: (_event, match) => {
        matchStore.applyServerMatch(match);
      },
      onRebase: (matchId, info) => {
        logger.warn('Score outbox rebased', { matchId, code: info.code, dropped: info.dropped });
        toast('warning', `Score changed on another device; showing the latest score. ${info.dropped} point${info.dropped === 1 ? '' : 's'} not applied.`);
        if (info.match) matchStore.applyServerMatch(info.match);
        const current = matchStore.findMatch(matchId);
        if (current) void matchStore.fetchMatch(current.tournamentId, matchId, undefined, undefined, { setCurrent: false, fresh: true });
        matchStore.refreshOverlay(matchId);
      },
      onRejected: (event, info) => {
        logger.warn('Score point rejected', { matchId: event.matchId, code: info.code });
        toast('error', info.code === 'MATCH_FINAL' ? 'This match is already final; the point was not recorded.' : `Point not recorded: ${info.message}`);
        void matchStore.fetchMatch(event.tournamentId, event.matchId, undefined, undefined, { setCurrent: false, fresh: true });
        matchStore.refreshOverlay(event.matchId);
      },
      onAuthRequired: (message, tournamentId) => {
        logger.warn('Score outbox paused: credential refused', { tournamentId, message });
        // C-07: a PIN device scoring another tournament cannot re-authorize these points; re-asking for its PIN
        // would loop. They stay queued (paused) until a PIN or sign-in for their tournament.
        const volunteer = useVolunteerAccessStore();
        if (volunteer.isVolunteerDevice && volunteer.currentSession && volunteer.currentSession.tournamentId !== tournamentId) return;
        sessionExpiredSignal.value = true;
        toast('warning', 'Your scoring session ended. Sign in or re-enter the PIN; queued points will sync then.');
      },
      onRetry: (event, message, attempt) => {
        if (attempt === 1) toast('warning', `Offline: points are saved on this device and will sync (${message}).`);
        logger.warn('Score point will be retried', { matchId: event.matchId, attempt });
      },
      onChange: () => {
        syncPendingCounts();
        for (const id of Object.keys(pendingByMatch.value)) matchStore.refreshOverlay(id);
      },
    },
  });

  matchStore.setOverlay((match) => {
    const pending = outbox.pending(match.id);
    return pending.length > 0 ? applyPendingEvents(match, pending) : match;
  });
  outbox.start();

  const pendingTotal = computed(() => Object.values(pendingByMatch.value).reduce((sum, n) => sum + n, 0));

  const pendingCount = (matchId: string): number => pendingByMatch.value[matchId] ?? 0;

  const isTapInFlight = (matchId: string, side: OutboxSide, delta: 1 | -1): boolean => Boolean(tapsInFlight.value[`${matchId}:${side}:${delta}`]);

  /** After a PIN re-entry or sign-in: send the queued taps. */
  const resumeOutbox = (): void => {
    sessionExpiredSignal.value = false;
    outbox.resume();
  };

  // C-04: any successful sign-in (a new staff session) sends the taps a refused credential left paused.
  watch(
    () => useAuthStore().session,
    (next) => {
      if (next) resumeOutbox();
    },
  );

  // --- Helpers ---

  // C-10: a copy the service worker answered from its cache (slow or no network) may be stale; its version and
  // lastSeq would give the first tap a SEQ_CONFLICT and the first command a 412. While online, the first tap or
  // command re-reads it once past the cache; if that fails (offline, timeout) scoring goes on with the held copy.
  const freshChecked = new WeakSet<Match>();
  const freshReads = new Map<string, Promise<void>>();
  const isOnline = (): boolean => typeof navigator === 'undefined' || navigator.onLine !== false;

  const refreshIfServedFromCache = async (tournamentId: string, matchId: string, held: Match): Promise<Match> => {
    let read = freshReads.get(matchId);
    if (!read) {
      if (!matchStore.isServedFromCache(matchId) || freshChecked.has(held) || !isOnline()) return held;
      freshChecked.add(held);
      read = matchStore.fetchMatch(tournamentId, matchId, undefined, undefined, { setCurrent: false, fresh: true }).finally(() => {
        freshReads.delete(matchId);
      });
      freshReads.set(matchId, read);
    }
    await read;
    return matchStore.serverMatch(matchId) ?? held;
  };

  const ensureMatch = async (tournamentId: string, matchId: string): Promise<Match> => {
    let held = matchStore.serverMatch(matchId);
    if (!held || typeof held.version !== 'number') {
      await matchStore.fetchMatch(tournamentId, matchId);
      held = matchStore.serverMatch(matchId);
      if (!held) throw new Error('Match not found');
    }
    return refreshIfServedFromCache(tournamentId, matchId, held);
  };

  /**
   * C-05 / CP-106: the same rule the scoring view locks on (tournament settings + category + stage). Match reads and
   * realtime pushes carry no scoringConfig, so the match's own copy is only the fallback without tournament context.
   */
  const scoringConfigFor = (match: Match): ScoringConfig => {
    const tournamentStore = useTournamentStore();
    const tournament = tournamentStore.currentTournament;
    if (tournament?.id !== match.tournamentId) return resolveMatchScoringConfig(match.scoringConfig ?? null);
    const category = tournamentStore.categories.find((c) => c.id === match.categoryId);
    return resolveMatchScoringConfig(tournament.settings, category, match.stageId);
  };

  const guardVolunteer = (tournamentId: string): Record<string, string> => {
    try {
      return authHeadersFor(tournamentId);
    } catch (err) {
      if (err instanceof VolunteerSessionExpiredError) sessionExpiredSignal.value = true;
      throw err;
    }
  };

  /**
   * Runs an If-Match command with the held version. A 412 (someone else changed the match) refetches once and
   * retries with the new version; the server re-validates the command against the fresh state.
   */
  const versioned = async <T extends { match: ApiMatch } | ApiMatch>(
    tournamentId: string,
    matchId: string,
    run: (version: number, headers: Record<string, string>) => Promise<T>,
  ): Promise<T> => {
    const headers = guardVolunteer(tournamentId);
    commandsInFlight.value = { ...commandsInFlight.value, [matchId]: true };
    try {
      const match = await ensureMatch(tournamentId, matchId);
      let result: T;
      try {
        result = await run(match.version as number, headers);
      } catch (err) {
        if (!isStaleVersion(err)) throw err;
        // C-10: past the service worker's cache, or the retry would take the same stale version again.
        await matchStore.fetchMatch(tournamentId, matchId, undefined, undefined, { fresh: true });
        const fresh = matchStore.serverMatch(matchId);
        if (!fresh || typeof fresh.version !== 'number') throw err;
        result = await run(fresh.version, headers);
      }
      matchStore.applyServerMatch('match' in result ? result.match : result);
      return result;
    } catch (err) {
      if (isApiError(err) && err.status === 401 && useVolunteerAccessStore().isVolunteerDevice) sessionExpiredSignal.value = true;
      throw err;
    } finally {
      const next = { ...commandsInFlight.value };
      delete next[matchId];
      commandsInFlight.value = next;
    }
  };

  // A fresh Idempotency-Key per attempt: the retry after a 412 is a new request, not a replay of the refused one.
  const commandHeader = (version: number): { 'If-Match': string; 'Idempotency-Key': string } => ({
    'If-Match': ifMatch(version),
    'Idempotency-Key': newIdempotencyKey(),
  });

  // --- Commands ---

  async function startMatch(tournamentId: string, matchId: string, _categoryId?: string, _levelId?: string, courtId?: string): Promise<void> {
    await versioned(tournamentId, matchId, (version, headers) =>
      call(
        api.POST('/tournaments/{tournamentId}/matches/{matchId}/start', {
          params: { path: { tournamentId, matchId }, header: commandHeader(version) },
          headers,
          body: courtId ? { courtId } : {},
        }),
        { toast: false },
      ),
    );
  }

  const tap = async (tournamentId: string, matchId: string, side: OutboxSide, delta: 1 | -1): Promise<void> => {
    const guardKey = `${matchId}:${side}:${delta}`;
    if (tapsInFlight.value[guardKey]) return;
    guardVolunteer(tournamentId);
    tapsInFlight.value = { ...tapsInFlight.value, [guardKey]: true };
    try {
      const server = await ensureMatch(tournamentId, matchId);
      const shown = matchStore.findMatch(matchId) ?? server;
      const game = currentGameOf(shown);
      if (!game) {
        toast('warning', 'Start the match or the next game before scoring.');
        return;
      }
      if (delta === 1 && shown.participant1Id && shown.participant2Id) {
        const pending = getPendingGameCompletion(game, shown.participant1Id, shown.participant2Id, scoringConfigFor(shown));
        if (pending.canComplete) {
          // The game is decided: complete it instead of adding points.
          toast('info', 'This game is decided. Complete the game before adding points.');
          return;
        }
      }
      if (delta === -1 && (side === 'participant1' ? game.score1 : game.score2) <= 0) return;
      await outbox.enqueue({ tournamentId, matchId, lastSeq: server.lastSeq ?? 0, gameNumber: game.gameNumber, side, delta });
      matchStore.refreshOverlay(matchId);
    } catch (err) {
      // The caller shows the failure (CP-005); queued points already taken are not affected.
      logger.error('Error recording point:', err);
      throw err;
    } finally {
      const next = { ...tapsInFlight.value };
      delete next[guardKey];
      tapsInFlight.value = next;
    }
  };

  async function updateScore(tournamentId: string, matchId: string, participant: OutboxSide, _categoryId?: string, _levelId?: string): Promise<void> {
    await tap(tournamentId, matchId, participant, 1);
  }

  async function decrementScore(tournamentId: string, matchId: string, participant: OutboxSide, _categoryId?: string, _levelId?: string): Promise<void> {
    await tap(tournamentId, matchId, participant, -1);
  }

  /** Waits for the outbox to drain for a match; completing needs every point on the server first. */
  const drain = async (matchId: string): Promise<void> => {
    await outbox.flush(matchId);
    if (outbox.pendingCount(matchId) > 0) {
      throw new Error(`${outbox.pendingCount(matchId)} point(s) are still waiting to sync. Reconnect, then complete the game.`);
    }
  };

  async function completeCurrentGame(tournamentId: string, matchId: string, _categoryId?: string, _levelId?: string): Promise<void> {
    await drain(matchId);
    const match = await ensureMatch(tournamentId, matchId);
    const game = currentGameOf(match);
    if (!game) throw new Error('No game available to complete');
    await versioned(tournamentId, matchId, (version, headers) =>
      call(
        api.POST('/tournaments/{tournamentId}/matches/{matchId}/games/complete', {
          params: { path: { tournamentId, matchId }, header: commandHeader(version) },
          headers,
          body: { gameNumber: game.gameNumber },
        }),
        { toast: false },
      ),
    );
  }

  async function completeMatch(
    tournamentId: string,
    matchId: string,
    scores: GameScore[],
    winnerId: string,
    _categoryId?: string,
    _levelId?: string,
  ): Promise<void> {
    await drain(matchId);
    await versioned(tournamentId, matchId, (version, headers) =>
      call(
        api.POST('/tournaments/{tournamentId}/matches/{matchId}/complete', {
          params: { path: { tournamentId, matchId }, header: commandHeader(version) },
          headers,
          body: { ...(scores.length > 0 ? { scores: toGameInputs(scores) } : {}), winnerId },
        }),
        { toast: false },
      ),
    );
  }

  // C-06: the server answer of a walkover or manual score supersedes the queued taps, so they are dropped only
  // after that command succeeded. A failed command (offline, 401, 412 twice, 422) leaves them queued.
  const discardSuperseded = async (matchId: string): Promise<void> => {
    await outbox.discard(matchId);
    matchStore.refreshOverlay(matchId);
  };

  /**
   * Ends a match early (#281). A walkover (no play) supersedes any queued taps; a retirement keeps the score at the
   * time, so every queued point is synced first.
   */
  async function recordWalkover(
    tournamentId: string,
    matchId: string,
    winnerId: string,
    _categoryId?: string,
    _levelId?: string,
    reason: WalkoverReason = 'no_show',
    note?: string,
    outcome: WalkoverOutcome = 'walkover',
  ): Promise<void> {
    if (outcome === 'retired') await drain(matchId);
    await versioned(tournamentId, matchId, (version, headers) =>
      call(
        api.POST('/tournaments/{tournamentId}/matches/{matchId}/walkover', {
          params: { path: { tournamentId, matchId }, header: commandHeader(version) },
          headers,
          body: { winnerId, reason, outcome, ...(note ? { note } : {}) },
        }),
        { toast: false },
      ),
    );
    await discardSuperseded(matchId);
  }

  /** Replaces the game scores (manual entry) and completes the match when they decide it. */
  async function submitManualScores(tournamentId: string, matchId: string, games: GameScore[], _categoryId?: string, _levelId?: string): Promise<void> {
    await versioned(tournamentId, matchId, (version, headers) =>
      call(
        api.PUT('/tournaments/{tournamentId}/matches/{matchId}/scores', {
          params: { path: { tournamentId, matchId }, header: commandHeader(version) },
          headers,
          body: { scores: toGameInputs(games), complete: true },
        }),
        { toast: false },
      ),
    );
    await discardSuperseded(matchId);
  }

  // --- Corrections ---

  async function correctMatchScore(
    tournamentId: string,
    matchId: string,
    correction: {
      originalScores: GameScore[];
      newScores: GameScore[];
      originalWinnerId?: string;
      newWinnerId?: string;
      reason: string;
      correctionType: 'manual' | 'correction';
      choice?: Schema<'CorrectionChoice'>;
      confirmedAffected?: string[];
    },
    _categoryId?: string,
    _levelId?: string,
  ): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
      // If-Match is the result revision, and a 412 is never retried here: someone else changed the result, and the
      // organizer must see the current one before saving again (spec 04).
      const headers = guardVolunteer(tournamentId);
      const match = await ensureMatch(tournamentId, matchId);
      const result = await call(
        api.POST('/tournaments/{tournamentId}/matches/{matchId}/corrections', {
          params: { path: { tournamentId, matchId }, header: commandHeader(match.resultRevision ?? 1) },
          headers,
          body: {
            scores: toGameInputs(correction.newScores),
            reason: correction.reason,
            ...(correction.choice ? { choice: correction.choice } : {}),
            ...(correction.confirmedAffected ? { confirmedAffected: correction.confirmedAffected } : {}),
          },
        }),
        { toast: false },
      );
      matchStore.applyServerMatch(result.match);
    } catch (err) {
      logger.error('Error correcting match score:', err);
      error.value = 'Failed to correct match score';
      throw err;
    } finally {
      loading.value = false;
    }
  }

  async function fetchCorrectionHistory(tournamentId: string, matchId: string, _categoryId?: string, _levelId?: string): Promise<void> {
    try {
      const list = await call(
        api.GET('/tournaments/{tournamentId}/matches/{matchId}/revisions', { params: { path: { tournamentId, matchId } } }),
        { toast: 'Failed to load correction history' },
      );
      // Newest first; each revision after the first replaced the one before it.
      const byNumber = new Map(list.items.map((r) => [r.number, r]));
      correctionHistory.value = list.items
        .filter((r) => r.replaces !== null)
        .map((r): ScoreCorrectionRecord => {
          const previous = r.replaces === null ? undefined : byNumber.get(r.replaces);
          return {
            id: `${matchId}-${r.number}`,
            matchId,
            originalScores: (previous?.games ?? []) as GameScore[],
            newScores: (r.games ?? []) as GameScore[],
            originalWinnerId: previous?.winnerId ?? undefined,
            newWinnerId: r.winnerId ?? undefined,
            reason: r.reason ?? '',
            correctionType: 'correction',
            correctedBy: r.recordedBy,
            correctedByName: r.recordedBy,
            correctedAt: toDate(r.recordedAt) ?? new Date(),
          };
        });
    } catch (err) {
      logger.error('Error fetching correction history:', err);
      correctionHistory.value = [];
    }
  }

  const isCommandInFlight = (matchId: string): boolean => Boolean(commandsInFlight.value[matchId]);

  return {
    correctionHistory,
    loading,
    error,
    sessionExpiredSignal,
    pendingByMatch,
    pendingTotal,
    tapsInFlight,
    commandsInFlight,
    pendingCount,
    isTapInFlight,
    isCommandInFlight,
    resumeOutbox,
    startMatch,
    updateScore,
    decrementScore,
    completeCurrentGame,
    completeMatch,
    recordWalkover,
    submitManualScores,
    correctMatchScore,
    fetchCorrectionHistory,
  };
});
