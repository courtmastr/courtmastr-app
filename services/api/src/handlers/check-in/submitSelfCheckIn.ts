// POST /tournaments/{tournamentId}/kiosk/self-check-ins: approved registrations in categories with check-in open
// only; participants are addressed as player/partner (no IDs at the kiosk, SEC-08); source recorded as kiosk.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body, json } from '../../handler-support';
import { errors } from '../../http/problem';
import { loadCategory, loadTournament } from '../../matches/support';
import { todayKey } from '../../workspace/common';
import { assertCheckInable, loadRegistration, writePresence } from '../../workspace/registrations';

export default defineHandler('submitSelfCheckIn', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  const input = body<Schema<'SelfCheckInRequest'>>(ctx);
  const tournament = await loadTournament(ctx, tournamentId);
  const registration = await loadRegistration(ctx, tournamentId, input.registrationId);
  const category = await loadCategory(ctx, tournamentId, registration.categoryId);
  if (category.checkInOpen !== true) throw errors.conflict('CHECK_IN_CLOSED', 'Check-in is not open for this category.');
  assertCheckInable(registration);
  const ids = input.participants.map((key) => (key === 'player' ? registration.playerId : registration.partnerPlayerId));
  if (ids.some((p) => !p)) throw errors.unprocessable('NOT_A_PARTICIPANT', 'This registration has no partner.');
  const day = await todayKey(ctx, tournament);
  const checkIn = await writePresence(ctx, { tournament, registration, day, playerIds: ids as string[], present: true, source: 'kiosk' });
  const participants = (
    [
      ['player', registration.playerId],
      ['partner', registration.partnerPlayerId],
    ] as const
  )
    .filter(([, p]) => Boolean(p))
    .map(([participantKey, p]) => ({ participantKey, present: checkIn.presence[p!] === true }));
  return json(200, { registrationId: registration.id, checkedIn: checkIn.allPresent, dateKey: day, participants });
});
