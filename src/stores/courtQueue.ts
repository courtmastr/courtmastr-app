// Court Queue Store - court assignment and the match queue over the API (E8, ARCH-06).
// The server claims courts with a conditional write (COR-06), checks the assignment blockers and releases courts in
// the same transaction as the match change; this store only sends commands and feeds the answers to the match store.
import { defineStore } from 'pinia';
import { ref } from 'vue';
import { useMatchStore } from '@/stores/matches';
import { useTournamentStore } from '@/stores/tournaments';
import { api, call, newIdempotencyKey, type Schema } from '@/services/api';
import { mapCourt } from '@/services/apiMappers';
import { authHeadersFor, withMatchVersion } from '@/stores/matchApiSupport';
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

export interface UnscheduleOptions {
  /** Kept for callers; the server decides what a reset clears. */
  clearInProgressState?: boolean;
  returnStatus?: 'scheduled' | 'ready';
}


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
    unscheduleMatch,
    getNextQueuedMatch,
    fetchCourtBoard,
    checkAndFixConsistency,
  };
});
