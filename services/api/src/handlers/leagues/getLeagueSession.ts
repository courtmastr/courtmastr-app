// GET .../league-sessions/{s}: the session with its people and fixtures (spec 05). Standby is anyone present (or set
// late or standby) today and not in the lineup, marked late when they arrived after the lock; the rest of the roster
// with no arrival recorded is enrolled-not-present.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { json } from '../../handler-support';
import { isIncomplete, isLateFor, loadSession, sessionToApi } from '../../league/session';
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
  // Decision 12: present (or set late or standby by staff) and not in the lineup is standby; late is derived here.
  const standby = [...roster.names.keys()].filter((p) => !lineup.includes(p) && ['present', 'late', 'standby'].includes(attendance.get(p)?.disposition ?? ''));
  const notPresent = [...roster.names.keys()].filter((p) => !lineup.includes(p) && !standby.includes(p) && attendance.get(p)?.disposition !== 'withdrawn');
  const groups = Math.floor(lineup.length / 4);
  const body: Schema<'LeagueSessionDetail'> = {
    session: sessionToApi(session),
    lineup: lineup.map(person),
    standby: standby.map((p) => ({ ...person(p), ...(isLateFor(session, p, attendance.get(p)) ? { late: true } : {}) })),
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
      // 5c: someone withdrew or is absent today; it counts for nobody and cannot be played (derived on read).
      ...(isIncomplete(f.match.status, [...f.sideA, ...f.sideB], (p) => attendance.get(p)?.disposition) ? { incomplete: true } : {}),
    })),
    incomplete: session.lineup ? lineup.slice(groups * 4).map(person) : [],
    pendingResults: fixtures.filter((f) => !isFinal(f.match.status)).length,
  };
  return json(200, body, { etag: etag(session.ver) });
});
