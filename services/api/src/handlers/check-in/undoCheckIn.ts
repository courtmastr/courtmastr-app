// DELETE .../registrations/{registrationId}/check-in: clears the day's check-in (If-Match = the day's version).
// The item is kept with every player absent and the version bumped, never deleted: deleting it would reset the
// version to 0, so a desk holding an older ETag could later undo (or re-check-in over) a newer check-in (ABA, CP-121).
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import { transaction } from '../../data/transaction';
import { json, queryString } from '../../handler-support';
import { errors } from '../../http/problem';
import { loadTournament } from '../../matches/support';
import { assertVersion, etag } from '../../middleware/conditional';
import { todayKey, tournamentAudit } from '../../workspace/common';
import { getCheckIn, loadRegistration, registrationLabel, registrationView, type CheckInRecord } from '../../workspace/registrations';

export default defineHandler('undoCheckIn', async (ctx) => {
  const { tournamentId, registrationId } = ctx.request.pathParams;
  const tournament = await loadTournament(ctx, tournamentId);
  const registration = await loadRegistration(ctx, tournamentId, registrationId);
  const day = queryString(ctx, 'dateKey') ?? (await todayKey(ctx, tournament));
  const current = await getCheckIn(ctx, tournamentId, day, registrationId);
  assertVersion(ctx.ifMatch, current?.ver ?? 0);
  if (!current) return json(200, registrationView(registration, null), { etag: etag(0) });
  const presence = Object.fromEntries(Object.keys(current.presence ?? {}).map((p) => [p, false]));
  const cleared: CheckInRecord = { ...current, presence, allPresent: false, ver: current.ver + 1 };
  const label = await registrationLabel(ctx, tournamentId, registration);
  await transaction(ctx.deps.table)
    .update(
      keys.checkIn(tournamentId, day, registrationId),
      'SET #presence = :presence, allPresent = :all, #ver = :next, updatedAt = :now',
      {
        condition: '#ver = :ver',
        names: { '#presence': 'presence', '#ver': 'ver' },
        values: { ':presence': presence, ':all': false, ':next': cleared.ver, ':ver': current.ver, ':now': ctx.now.toISOString() },
      },
      () => errors.preconditionFailed('The check-in changed since it was read.'),
    )
    .put(
      tournamentAudit(ctx, tournamentId, {
        action: 'check_in_undo',
        entityType: 'registration',
        entityId: registration.id,
        description: `Undid check-in of ${label}`,
        metadata: { dateKey: day },
      }),
    )
    .commit();
  return json(200, registrationView(registration, cleared), { etag: etag(cleared.ver) });
});
