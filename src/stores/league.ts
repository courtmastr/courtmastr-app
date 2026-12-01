// League store (spec 05, 5b): sessions of a league, one session's detail, and the session and season tables.
// Writes carry a fresh Idempotency-Key; the lineup lock also carries the session version it was read at.
import { defineStore } from 'pinia';
import { ref } from 'vue';
import { api, call, collectPages, newIdempotencyKey, type Schema } from '@/services/api';
import { ifMatch } from '@/stores/matchApiSupport';

export type LeagueSession = Schema<'LeagueSession'>;
export type LeagueSessionDetail = Schema<'LeagueSessionDetail'>;
export type LeagueStandings = Schema<'LeagueStandings'>;

export const useLeagueStore = defineStore('league', () => {
  const sessions = ref<LeagueSession[]>([]);
  const detail = ref<LeagueSessionDetail | null>(null);
  const sessionTable = ref<LeagueStandings | null>(null);
  const seasonTable = ref<LeagueStandings | null>(null);
  /** Person id to tournament player id: attendance is recorded on the player. */
  const playerOfPerson = ref<Map<string, string>>(new Map());
  const roster = ref<Schema<'Player'>[]>([]);
  const loading = ref(false);
  const error = ref<string | null>(null);

  const key = (): { 'Idempotency-Key': string } => ({ 'Idempotency-Key': newIdempotencyKey() });

  async function fetchSessions(tournamentId: string): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
      const [list, season] = await Promise.all([
        call(api.GET('/tournaments/{tournamentId}/league-sessions', { params: { path: { tournamentId } } }), { toast: 'Failed to load sessions' }),
        call(api.GET('/tournaments/{tournamentId}/league-standings', { params: { path: { tournamentId } } }), { toast: 'Failed to load the season table' }),
      ]);
      sessions.value = list.items;
      seasonTable.value = season;
    } catch (err) {
      error.value = err instanceof Error ? err.message : 'Failed to load the league';
      console.error('Error fetching league sessions:', err);
      throw err;
    } finally {
      loading.value = false;
    }
  }

  async function fetchSession(tournamentId: string, sessionId: string): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
      const [one, table] = await Promise.all([
        call(api.GET('/tournaments/{tournamentId}/league-sessions/{sessionId}', { params: { path: { tournamentId, sessionId } } }), { toast: 'Failed to load the session' }),
        call(api.GET('/tournaments/{tournamentId}/league-standings', { params: { path: { tournamentId }, query: { sessionId } } }), { toast: 'Failed to load the table' }),
      ]);
      detail.value = one;
      sessionTable.value = table;
    } catch (err) {
      error.value = err instanceof Error ? err.message : 'Failed to load the session';
      console.error('Error fetching league session:', err);
      throw err;
    } finally {
      loading.value = false;
    }
  }

  async function createSession(tournamentId: string, body: Schema<'LeagueSessionCreate'>): Promise<LeagueSession> {
    const created = await call(api.POST('/tournaments/{tournamentId}/league-sessions', { params: { path: { tournamentId }, header: key() }, body }), { toast: 'Failed to create the session' });
    sessions.value = [...sessions.value, created].sort((a, b) => a.startAt.localeCompare(b.startAt));
    return created;
  }

  /** Locks the lineup in order. Refusals (NOT_PRESENT, DUPLICATE_PERSON, 412) are thrown for the page to word. */
  async function lockLineup(tournamentId: string, session: LeagueSession, personIds: string[]): Promise<void> {
    await call(
      api.POST('/tournaments/{tournamentId}/league-sessions/{sessionId}/lineup', {
        params: { path: { tournamentId, sessionId: session.id }, header: { ...key(), 'If-Match': ifMatch(session.version) } },
        body: { personIds },
      }),
      { toast: false },
    );
    await fetchSession(tournamentId, session.id);
  }

  /** Opens a locked lineup again (5c re-lock). FIXTURES_IN_PLAY and 412 are thrown for the page to word. */
  async function unlockLineup(tournamentId: string, session: LeagueSession): Promise<void> {
    try {
      await call(
        api.DELETE('/tournaments/{tournamentId}/league-sessions/{sessionId}/lineup', {
          params: { path: { tournamentId, sessionId: session.id }, header: { ...key(), 'If-Match': ifMatch(session.version) } },
        }),
        { toast: false },
      );
    } finally {
      await fetchSession(tournamentId, session.id);
    }
  }

  /** Closes with the counter the page read; STALE_COUNTER is thrown and the page reloads the table. */
  async function closeSession(tournamentId: string, sessionId: string, expectedCounter: number): Promise<void> {
    try {
      await call(api.POST('/tournaments/{tournamentId}/league-sessions/{sessionId}/close', { params: { path: { tournamentId, sessionId }, header: key() }, body: { expectedCounter } }), { toast: false });
    } finally {
      await fetchSession(tournamentId, sessionId);
    }
  }

  async function fetchRoster(tournamentId: string): Promise<void> {
    const items = await collectPages((cursor) =>
      call(api.GET('/tournaments/{tournamentId}/players', { params: { path: { tournamentId }, query: { cursor, limit: 100 } } }), { toast: 'Failed to load players' }),
    );
    roster.value = [...items].sort((a, b) => `${a.lastName} ${a.firstName}`.localeCompare(`${b.lastName} ${b.firstName}`));
    playerOfPerson.value = new Map(items.map((p) => [p.globalPlayerId ?? p.id, p.id]));
  }

  /** Enrols a player in the league roster (spec 05: the roster is the tournament's players). */
  async function addRosterPlayer(tournamentId: string, player: { firstName: string; lastName: string; email?: string; globalPlayerId?: string }): Promise<void> {
    await call(
      api.POST('/tournaments/{tournamentId}/players', {
        params: { path: { tournamentId }, header: key() },
        body: {
          firstName: player.firstName.trim(),
          lastName: player.lastName.trim(),
          ...(player.email?.trim() ? { email: player.email.trim() } : {}),
          ...(player.globalPlayerId ? { globalPlayerId: player.globalPlayerId } : {}),
        },
      }),
      { toast: false },
    );
    await fetchRoster(tournamentId);
  }

  async function removeRosterPlayer(tournamentId: string, playerId: string): Promise<void> {
    await call(api.DELETE('/tournaments/{tournamentId}/players/{playerId}', { params: { path: { tournamentId, playerId } } }), { toast: false });
    await fetchRoster(tournamentId);
  }

  /** Records a person's attendance for the session day, then reloads the session (standby and lineup follow it). */
  async function recordAttendance(tournamentId: string, session: LeagueSession, personId: string, disposition: Schema<'AttendanceDisposition'>): Promise<void> {
    const playerId = playerOfPerson.value.get(personId) ?? personId;
    await call(
      api.PUT('/tournaments/{tournamentId}/players/{playerId}/attendance', {
        params: { path: { tournamentId, playerId }, header: key() },
        body: { disposition, dateKey: session.day },
      }),
      { toast: 'Failed to record attendance' },
    );
    await fetchSession(tournamentId, session.id);
  }

  async function reopenSession(tournamentId: string, sessionId: string, reason: string): Promise<void> {
    await call(api.POST('/tournaments/{tournamentId}/league-sessions/{sessionId}/reopen', { params: { path: { tournamentId, sessionId }, header: key() }, body: { reason } }), { toast: false });
    await fetchSession(tournamentId, sessionId);
  }

  return {
    sessions,
    detail,
    sessionTable,
    seasonTable,
    playerOfPerson,
    roster,
    loading,
    error,
    fetchSessions,
    fetchSession,
    fetchRoster,
    addRosterPlayer,
    removeRosterPlayer,
    createSession,
    recordAttendance,
    lockLineup,
    unlockLineup,
    closeSession,
    reopenSession,
  };
});
