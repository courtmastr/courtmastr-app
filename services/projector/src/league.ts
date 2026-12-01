// The public league table (spec 05 5c): the season (closed sessions summed) and the latest closed session, names and
// numbers only. Person ids map to roster names; nothing else about a person is written.
import { seasonStandings, type LeagueSession, type StandingsRow } from '@courtmastr/domain';
import type { Schema } from '@courtmastr/api-types';
import type { TournamentSource } from './source';

const personOf = (p: { id: string; globalPlayerId?: string | null }): string => p.globalPlayerId ?? p.id;

export const toPublicLeagueStandings = (source: TournamentSource): Schema<'PublicLeagueStandings'> => {
  const names = new Map(source.players.map((p) => [personOf(p), `${p.firstName} ${p.lastName}`.trim() || 'Player']));
  const row = (r: StandingsRow): Schema<'PublicLeagueRow'> => ({
    rank: r.rank,
    name: names.get(r.personId) ?? 'Player',
    played: r.played,
    won: r.won,
    pointsFor: r.pointsFor,
    pointsAgainst: r.pointsAgainst,
    pointsDifference: r.pointsDifference,
  });
  const closed = source.leagueSessions.filter((s) => s.state === 'closed' && s.snapshots.length > 0).sort((a, b) => a.day.localeCompare(b.day) || a.name.localeCompare(b.name));
  const season = seasonStandings(closed.map((s) => ({ id: s.id, state: s.state, lineup: null, counter: 0, snapshots: s.snapshots.map((x) => [...x]), reopenReasons: [] }) satisfies LeagueSession));
  const latest = closed.at(-1);
  return {
    tournamentId: source.tournament.id,
    season: season.map(row),
    sessionsPlayed: closed.length,
    latestSession: latest ? { name: latest.name, day: latest.day, rows: (latest.snapshots.at(-1) ?? []).map(row) } : null,
  };
};
