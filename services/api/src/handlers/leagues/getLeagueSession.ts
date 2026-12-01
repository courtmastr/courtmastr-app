// GET .../league-sessions/{s}: the session with its people and fixtures (spec 05). Standby is anyone present or late
// today and not in the lineup; enrolled-not-present is the rest of the roster with no arrival recorded.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { json } from '../../handler-support';
import { loadSession, sessionToApi } from '../../league/session';
import { loadRoster, sessionFixtures } from '../../league/standings';
import { isFinal } from '../../matches/match-state';
import { etag } from '../../middleware/conditional';
import { attendanceOfDay } from '../../workspace/attendance';

export default defineHandler('getLeagueSession', async (ctx) => {
  const { tournamentId, sessionId } = ctx.request.pathParams;
  const session = await loadSession(ctx, tournamentId, sessionId);
  const [roster, attendance] = await Promise.all([loadRoster(ctx, tournamentId), attendanceOfDay(ctx, tournamentId, session.day)]);
  const fixtures = await sessionFixtures(ctx, session, roster);
  const person = (personId: string): Schema<'LeaguePerson'> => ({ personId, name: roster.names.get(personId) ?? personId });
  const lineup = session.lineup ?? [];
  const arrived = (p: string): boolean => ['present', 'late'].includes(attendance.get(p)?.disposition ?? '');
  const standby = [...roster.names.keys()].filter((p) => !lineup.includes(p) && (arrived(p) || attendance.get(p)?.disposition === 'standby'));
  const notPresent = [...roster.names.keys()].filter((p) => !lineup.includes(p) && !standby.includes(p) && attendance.get(p)?.disposition !== 'withdrawn');
  const groups = Math.floor(lineup.length / 4);
  const body: Schema<'LeagueSessionDetail'> = {
    session: sessionToApi(session),
    lineup: lineup.map(person),
    standby: standby.map(person),
    enrolledNotPresent: notPresent.map(person),
    fixtures: fixtures.map((f) => ({
      fixtureKey: f.id,
      matchId: f.match.apiMatchId,
      group: f.group,
      round: f.round,
      sideA: f.sideA.map(person),
      sideB: f.sideB.map(person),
      ...(f.match.courtId ?? f.match.plannedCourtId ? { courtId: (f.match.courtId ?? f.match.plannedCourtId) as string } : {}),
      ...(f.match.plannedStartAt ? { plannedStartAt: f.match.plannedStartAt } : {}),
      status: f.match.status,
    })),
    incomplete: session.lineup ? lineup.slice(groups * 4).map(person) : [],
    pendingResults: fixtures.filter((f) => !isFinal(f.match.status)).length,
  };
  return json(200, body, { etag: etag(session.ver) });
});
