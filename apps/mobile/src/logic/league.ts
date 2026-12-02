// League session cards for the player's Today screen (spec 05 5c): the lineup place, standby and late flags, and the
// player's fixtures in that session. listMyMatches already returns fixtures as matches; a fixture belongs to the
// session whose hidden category it is in (matched by categoryId: two sessions may share a name).
import type { MyLeagueSession, MyMatch } from '../services/mobileEndpoints';

export interface LeagueSessionCard {
  readonly session: MyLeagueSession;
  /** "In the lineup", "Standby, no fixtures", "Standby: arrived after the lineup was locked", or the open state. */
  readonly status: string;
  readonly fixtures: MyMatch[];
}

export const leagueStatus = (s: MyLeagueSession): string => {
  if (s.inLineup) return 'In the lineup';
  if (s.late) return 'Standby: arrived after the lineup was locked';
  if (s.standby) return s.state === 'open' ? 'Checked in. The lineup is not locked yet.' : 'Standby, no fixtures';
  if (s.state === 'open') return 'The lineup is not locked yet';
  return 'Not in the lineup';
};

const startOf = (m: MyMatch): number => {
  const t = Date.parse(m.estimatedStartAt ?? m.plannedStartAt ?? '');
  return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t;
};

/** One card per session, with that session's fixtures for the player in start order (round order when untimed). */
export const leagueSessionCards = (sessions: readonly MyLeagueSession[], matches: readonly MyMatch[]): LeagueSessionCard[] =>
  sessions.map((session) => ({
    session,
    status: leagueStatus(session),
    fixtures: session.inLineup
      ? matches
          .filter((m) => m.tournamentId === session.tournamentId && m.categoryId === session.categoryId)
          .sort((a, b) => startOf(a) - startOf(b) || (a.round ?? 0) - (b.round ?? 0))
      : [],
  }));
