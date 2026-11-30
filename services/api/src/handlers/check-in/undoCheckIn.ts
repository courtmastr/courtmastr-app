// DELETE .../registrations/{registrationId}/check-in: marks the registration's people absent for the day (If-Match =
// the day's version, the sum of its people's attendance versions). Versions only grow, so a desk holding an older
// ETag cannot later undo a newer check-in (ABA, CP-121). Refused while a person is called or on court.
import { defineHandler } from '../../context';
import { json, queryString } from '../../handler-support';
import { loadTournament } from '../../matches/support';
import { etag } from '../../middleware/conditional';
import { bibsOfRegistrations } from '../../workspace/bibs';
import { todayKey, tournamentAudit } from '../../workspace/common';
import { getCheckIn, loadRegistration, playersOf, registrationLabel, registrationView, sourceOf, writePresence } from '../../workspace/registrations';
import { assertVersion } from '../../middleware/conditional';

export default defineHandler('undoCheckIn', async (ctx) => {
  const { tournamentId, registrationId } = ctx.request.pathParams;
  const tournament = await loadTournament(ctx, tournamentId);
  const registration = await loadRegistration(ctx, tournamentId, registrationId);
  const day = queryString(ctx, 'dateKey') ?? (await todayKey(ctx, tournament));
  const current = await getCheckIn(ctx, tournamentId, day, registrationId);
  assertVersion(ctx.ifMatch, current?.ver ?? 0);
  const bibs = await bibsOfRegistrations(ctx, tournamentId, [registration]);
  if (!current) return json(200, registrationView(registration, null, bibs), { etag: etag(0) });
  const label = await registrationLabel(ctx, tournamentId, registration);
  const cleared = await writePresence(ctx, {
    tournament,
    registration,
    day,
    playerIds: playersOf(registration),
    present: false,
    source: sourceOf(ctx),
    decorate: (tx) =>
      tx.put(tournamentAudit(ctx, tournamentId, { action: 'check_in_undo', entityType: 'registration', entityId: registration.id, description: `Undid check-in of ${label}`, metadata: { dateKey: day } })),
  });
  return json(200, registrationView(registration, cleared, bibs), { etag: etag(cleared.ver) });
});
