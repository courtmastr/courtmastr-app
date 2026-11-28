// POST .../registrations/{registrationId}/self-check-in: a signed-in player checks themselves in (web or app), with
// the venue QR code or, while settings.allowSelfCheckIn is on (default), without it. Authz `self`; a given venue code
// is verified. Only the caller's own player is marked present; source `self`; audited in the same transaction.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body, callerUserId, json } from '../../handler-support';
import { errors } from '../../http/problem';
import { loadCategory, loadTournament } from '../../matches/support';
import { InvalidAppLink, signingKeys, verifyAppLink } from '../../workspace/app-links';
import { todayKey, tournamentAudit } from '../../workspace/common';
import { assertCheckInable, loadRegistration, writePresence } from '../../workspace/registrations';

export default defineHandler('selfCheckIn', async (ctx) => {
  const { tournamentId, registrationId } = ctx.request.pathParams;
  const userId = callerUserId(ctx);
  const input = body<Schema<'PlayerSelfCheckInRequest'>>(ctx);
  if (input.venueCode !== undefined) {
    try {
      const claims = verifyAppLink(input.venueCode, signingKeys(await ctx.deps.secrets.get('volunteerSessionKey')), ctx.now.getTime());
      if (claims.kind !== 'venue_check_in' || claims.tournamentId !== tournamentId) throw new InvalidAppLink('wrong code');
    } catch (err) {
      if (!(err instanceof InvalidAppLink)) throw err;
      throw errors.unprocessable('VENUE_CODE_INVALID', 'Scan the check-in QR code at the venue desk again.');
    }
  }
  const tournament = await loadTournament(ctx, tournamentId);
  // PD-4: without the venue QR, self check-in needs the organizer's "Self check-in" setting (absent = on).
  if (input.venueCode === undefined && tournament.settings.allowSelfCheckIn === false) {
    throw errors.unprocessable('VENUE_CODE_REQUIRED', 'Self check-in is off for this tournament. Scan the QR code at the venue desk or see the front desk.');
  }
  const registration = await loadRegistration(ctx, tournamentId, registrationId);
  const category = await loadCategory(ctx, tournamentId, registration.categoryId);
  if (category.checkInOpen !== true) throw errors.conflict('CHECK_IN_CLOSED', 'Check-in is not open for this category.');
  assertCheckInable(registration);
  const day = await todayKey(ctx, tournament);
  if (input.dateKey && input.dateKey !== day) throw errors.unprocessable('WRONG_DAY', `Check-in is for ${day} today.`);

  const slots = (
    [
      ['player', registration.playerId],
      ['partner', registration.partnerPlayerId],
    ] as const
  ).filter((slot): slot is readonly ['player' | 'partner', string] => Boolean(slot[1]));
  const rosterUsers = await Promise.all(slots.map(async ([, playerId]) => (await ctx.deps.repos.players.get(tournamentId, playerId))?.userId ?? null));
  let mine = slots.filter((_, i) => rosterUsers[i] === userId).map(([, playerId]) => playerId);
  // A self-registered entry whose roster row is not linked yet: the registrant is the player.
  if (mine.length === 0 && registration.selfRegistered === true && registration.registeredBy === userId) mine = [registration.playerId];
  if (mine.length === 0) throw errors.forbidden('NOT_YOUR_REGISTRATION', 'Only a player of this entry can check in for it.');

  const checkIn = await writePresence(ctx, {
    tournament,
    registration,
    day,
    playerIds: mine,
    present: true,
    source: 'self',
    decorate: (tx) =>
      tx.put(
        tournamentAudit(ctx, tournamentId, {
          action: 'checkin_self',
          entityType: 'registration',
          entityId: registration.id,
          description: input.venueCode ? 'Player checked in from the app (venue QR).' : 'Player checked in from their own device.',
          metadata: { dateKey: day, playerIds: mine },
        }),
      ),
  });
  const participants = slots.map(([participantKey, playerId]) => ({ participantKey, present: checkIn.presence[playerId] === true }));
  const result: Schema<'SelfCheckInResult'> = { registrationId: registration.id, checkedIn: checkIn.allPresent, dateKey: day, participants };
  return json(200, result);
});
