// The player view of league sessions (spec 05 5c): for each league where one of the caller's linked roster entries
// is enrolled, the sessions that are today's or still open or locked, and whether the caller is in the lineup, on
// standby, and late. Only the caller's own attendance and lineup place are read; no other player's data is returned.
import type { Schema } from '@courtmastr/api-types';
import type { RequestContext } from '../context';
import { gsiKeys, keys } from '../data/keys';
import { todayKey } from '../workspace/common';
import { MY_MATCHES_TOURNAMENT_LIMIT, liveScoresOf, tournamentView } from '../workspace/my-matches';
import { personIdOf } from '../workspace/persons';
import { isLateFor, isLeague, listSessions } from './session';

const STANDBY = new Set(['present', 'late', 'standby']);

export const listMyLeagueSessions = async (ctx: RequestContext, userId: string): Promise<Schema<'MyLeagueSession'>[]> => {
  const links = await ctx.deps.table.queryAll({
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
    ExpressionAttributeValues: { ':pk': gsiKeys.userPartition(userId), ':prefix': keys.userTournamentPlayerPrefix },
    ConsistentRead: true,
  });
  const playersOf = new Map<string, string[]>();
  for (const link of links) playersOf.set(String(link.tournamentId), [...(playersOf.get(String(link.tournamentId)) ?? []), String(link.playerId)]);
  const out: Schema<'MyLeagueSession'>[] = [];
  // Same cap as My matches: the newest leagues first, so a long history cannot fan out into hundreds of reads.
  const leagues = (await Promise.all([...playersOf.keys()].map((t) => ctx.deps.repos.tournaments.get(t))))
    .filter((t): t is NonNullable<typeof t> => t !== null && isLeague(t) && !t.archived)
    .sort((a, b) => b.startDate.localeCompare(a.startDate))
    .slice(0, MY_MATCHES_TOURNAMENT_LIMIT);
  for (const tournament of leagues) {
    const tournamentId = tournament.id;
    const playerIds = playersOf.get(tournamentId) ?? [];
    // The link row is only an index: the player record itself must still name this user.
    const players = (await Promise.all(playerIds.map((p) => ctx.deps.repos.players.get(tournamentId, p)))).filter((p): p is NonNullable<typeof p> => p !== null && p.userId === userId);
    if (players.length === 0) continue;
    const persons = players.map(personIdOf);
    const today = await todayKey(ctx, tournament);
    const sessions = (await listSessions(ctx, tournamentId)).filter((s) => s.day === today || s.state !== 'closed');
    if (sessions.length === 0) continue;
    const view = tournamentView(tournament, await liveScoresOf(ctx, tournament));
    for (const session of sessions) {
      const attendance = await ctx.deps.table.batchGet(persons.map((p) => keys.attendance(tournamentId, session.day, p)), { consistent: true });
      const byPerson = new Map(attendance.map((a) => [String(a.personId), { disposition: String(a.disposition), updatedAt: a.updatedAt as string | undefined }]));
      // With two linked entries in one league (rare), the one in the lineup speaks for the caller.
      const person = persons.find((p) => session.lineup?.includes(p)) ?? persons.find((p) => byPerson.has(p)) ?? persons[0];
      const inLineup = session.state !== 'open' && Boolean(session.lineup?.includes(person));
      const record = byPerson.get(person);
      out.push({
        tournament: view,
        session: { id: session.id, name: session.name, day: session.day, state: session.state, categoryId: session.categoryId },
        inLineup,
        standby: !inLineup && STANDBY.has(record?.disposition ?? ''),
        late: !inLineup && (record?.disposition === 'late' || isLateFor(session, person, record)),
      });
    }
  }
  return out.sort((a, b) => a.session.day.localeCompare(b.session.day) || a.tournament.name.localeCompare(b.tournament.name));
};
