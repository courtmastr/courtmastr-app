// PUT .../registrations/{registrationId}/check-in: marks players present for a day (default: today in the
// tournament timezone, O17). If-Match and ETag are the day's check-in version (COR-07); the source comes from
// the credential, never the body.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body, json } from '../../handler-support';
import { errors } from '../../http/problem';
import { loadTournament } from '../../matches/support';
import { etag } from '../../middleware/conditional';
import { bibsOfRegistrations } from '../../workspace/bibs';
import { todayKey, tournamentAudit } from '../../workspace/common';
import { assertCheckInable, loadRegistration, playersOf, registrationLabel, registrationView, sourceOf, writePresence } from '../../workspace/registrations';

export default defineHandler('checkInRegistration', async (ctx) => {
  const { tournamentId, registrationId } = ctx.request.pathParams;
  const input = body<Schema<'CheckInRequest'> | undefined>(ctx) ?? {};
  const tournament = await loadTournament(ctx, tournamentId);
  const registration = await loadRegistration(ctx, tournamentId, registrationId);
  assertCheckInable(registration);
  const players = playersOf(registration);
  const playerIds = input.participantIds ?? players;
  const unknown = playerIds.filter((p) => !players.includes(p));
  if (unknown.length > 0) throw errors.unprocessable('NOT_A_PARTICIPANT', `Not a player of this registration: ${unknown.join(', ')}.`);
  const day = input.dateKey ?? (await todayKey(ctx, tournament));
  const source = sourceOf(ctx);
  const label = await registrationLabel(ctx, tournamentId, registration);
  const checkIn = await writePresence(ctx, {
    tournament,
    registration,
    day,
    playerIds,
    present: true,
    source,
    decorate: (tx) =>
      tx.put(
        tournamentAudit(ctx, tournamentId, {
          action: 'check_in',
          entityType: 'registration',
          entityId: registration.id,
          description: `Checked in ${label}`,
          metadata: { dateKey: day, playerIds, source },
        }),
      ),
  });
  return json(200, registrationView(registration, checkIn, await bibsOfRegistrations(ctx, tournamentId, [registration])), { etag: etag(checkIn.ver) });
});
