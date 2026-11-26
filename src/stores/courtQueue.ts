// Court Queue Store - court assignment and the match queue over the API (E8, ARCH-06).
// The server claims courts with a conditional write (COR-06), checks the assignment blockers and releases courts in
// the same transaction as the match change; this store only sends commands and feeds the answers to the match store.
import { defineStore } from 'pinia';
import { ref } from 'vue';
import type { AssignmentGateOptions } from '@courtmastr/domain';
import { useMatchStore } from '@/stores/matches';
import { useTournamentStore } from '@/stores/tournaments';
import { api, call, newIdempotencyKey, type Schema } from '@/services/api';
import { mapCourt } from '@/services/apiMappers';
import { authHeadersFor, withMatchVersion } from '@/stores/matchApiSupport';
import type { Match } from '@/types';
import { logger } from '@/utils/logger';

type ApiMatch = Schema<'Match'>;

export interface AssignCourtOptions extends AssignmentGateOptions {
  /** Override soft blockers (rest time, player busy, not checked in). Organizer only; audited by the server. */
  force?: boolean;
}

export interface UnscheduleOptions {
  /** Kept for callers; the server decides what a reset clears. */
  clearInProgressState?: boolean;
  returnStatus?: 'scheduled' | 'ready';
}

const DEFAULT_DELAY_MINUTES = 15;

export const useCourtQueueStore = defineStore('courtQueue', () => {
  const matchStore = useMatchStore();
  const busy = ref<Record<string, boolean>>({});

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

  /** Puts a match on a court. `force` (or the legacy `ignoreCheckInGate`) overrides soft blockers. */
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
              body: { courtId, force },
            }),
            { toast: false },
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

  /** Calls the players to the court (sets calledAt; the server notifies linked users). */
  async function announceMatch(tournamentId: string, matchId: string, _categoryId?: string, _levelId?: string): Promise<void> {
    await track(matchId, () =>
      withMatchVersion(
        tournamentId,
        matchId,
        (req) =>
          call(api.POST('/tournaments/{tournamentId}/matches/{matchId}/announce', { params: { path: { tournamentId, matchId }, header: req.header }, headers: req.headers }), {
            toast: 'Failed to announce match',
          }),
        (match) => match,
      ),
    );
  }

  /** Sends the match to the back of the queue, releasing its court and shifting its planned time. */
  async function delayMatch(
    tournamentId: string,
    matchId: string,
    _categoryId: string | undefined,
    reason: string,
    _levelId?: string,
    minutes: number = DEFAULT_DELAY_MINUTES,
  ): Promise<void> {
    await track(matchId, () =>
      withMatchVersion(
        tournamentId,
        matchId,
        (req) =>
          call(
            api.POST('/tournaments/{tournamentId}/matches/{matchId}/delay', {
              params: { path: { tournamentId, matchId }, header: req.header },
              headers: req.headers,
              body: { minutes, ...(reason ? { reason: reason.slice(0, 300) } : {}) },
            }),
            { toast: 'Failed to delay match' },
          ),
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

  const applyPage = (page: { items: ApiMatch[] }): void => {
    page.items.forEach((m) => matchStore.applyServerMatch(m));
  };

  /** Sets the queue order of the given (queued) matches. */
  async function reorderQueue(tournamentId: string, matchIds: string[], _categoryId?: string, _levelId?: string): Promise<void> {
    if (matchIds.length === 0) return;
    const page = await call(
      api.PUT('/tournaments/{tournamentId}/queue', {
        params: { path: { tournamentId }, header: { 'Idempotency-Key': newIdempotencyKey() } },
        headers: authHeadersFor(tournamentId),
        body: { matchIds },
      }),
      { toast: 'Failed to reorder queue' },
    );
    applyPage(page);
  }

  async function resetQueue(tournamentId: string, mode: 'fifo' | 'by_round', categoryId?: string): Promise<void> {
    const page = await call(
      api.POST('/tournaments/{tournamentId}/queue/reset', {
        params: { path: { tournamentId }, header: { 'Idempotency-Key': newIdempotencyKey() } },
        headers: authHeadersFor(tournamentId),
        body: { mode, ...(categoryId ? { categoryId } : {}) },
      }),
      { toast: 'Failed to reset queue' },
    );
    applyPage(page);
  }

  async function resetQueueToFIFO(tournamentId: string, categoryId?: string, _levelId?: string): Promise<void> {
    await resetQueue(tournamentId, 'fifo', categoryId);
  }

  async function sortQueueByRound(tournamentId: string, categoryId?: string, _levelId?: string): Promise<void> {
    await resetQueue(tournamentId, 'by_round', categoryId);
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
    assignMatchToCourt,
    assignCourt: assignMatchToCourt,
    unassignMatchCourt,
    markMatchReady,
    announceMatch,
    delayMatch,
    unscheduleMatch,
    reorderQueue,
    resetQueueToFIFO,
    sortQueueByRound,
    getNextQueuedMatch,
    checkAndFixConsistency,
  };
});
