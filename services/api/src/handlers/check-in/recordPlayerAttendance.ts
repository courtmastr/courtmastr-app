// PUT /players/{p}/attendance: the person's disposition for a day, covering every division they play (slice 2a).
// Leaving present while called or on court is refused until the call is undone (409 PERSON_ON_COURT).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body, json } from '../../handler-support';
import { errors } from '../../http/problem';
import { loadTournament } from '../../matches/support';
import { arrivesLate } from '../../league/session';
import { recordAttendance } from '../../workspace/attendance';
import { formatDateKey } from '@courtmastr/domain';
import { todayKey, tournamentAudit, tournamentTimeZone } from '../../workspace/common';
import { personOfPlayer } from '../../workspace/persons';
import { sourceOf } from '../../workspace/registrations';

export default defineHandler('recordPlayerAttendance', async (ctx) => {
  const { tournamentId, playerId } = ctx.request.pathParams;
  const input = body<Schema<'PlayerAttendanceRequest'>>(ctx);
  const tournament = await loadTournament(ctx, tournamentId);
  const person = await personOfPlayer(ctx, tournamentId, playerId);
  if (!person) throw errors.notFound('PLAYER_NOT_FOUND', 'Player not found.');
  const today = await todayKey(ctx, tournament);
  const day = input.dateKey ?? today;
  // L3: only the tournament's own days (in its timezone), and today.
  if (day !== today) {
    const zone = await tournamentTimeZone(ctx, tournament);
    const [first, last] = [formatDateKey(new Date(tournament.startDate), zone), formatDateKey(new Date(tournament.endDate), zone)];
    if (!(day >= first && day <= last)) throw errors.unprocessable('DATE_OUT_OF_RANGE', `Attendance can be recorded for ${first} to ${last} only.`);
  }
  // Spec 05 decision 12: in a league, arriving after the day's lineup is locked (and not in it) is recorded as late.
  const disposition = input.disposition === 'present' && (await arrivesLate(ctx, tournament, day, person.personId)) ? 'late' : input.disposition;
  const [change] = await recordAttendance(ctx, {
    tournament,
    day,
    people: [person],
    disposition,
    source: sourceOf(ctx),
    decorate: (tx) =>
      tx.put(
        tournamentAudit(ctx, tournamentId, {
          action: 'attendance.recorded',
          entityType: 'player',
          entityId: playerId,
          description: `${person.name}: ${disposition} on ${day}.`,
          metadata: { personId: person.personId, dateKey: day, disposition },
        }),
      ),
  });
  const result: Schema<'PlayerAttendance'> = { playerId, personId: person.personId, dateKey: day, disposition: change.disposition, version: change.version, changed: change.changed };
  return json(200, result);
});
