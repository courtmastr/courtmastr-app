// DELETE .../registrations/{registrationId}/check-in: removes the day's check-in (If-Match = the day's version).
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import { transaction } from '../../data/transaction';
import { json, queryString } from '../../handler-support';
import { errors } from '../../http/problem';
import { loadTournament } from '../../matches/support';
import { assertVersion, etag } from '../../middleware/conditional';
import { todayKey } from '../../workspace/common';
import { getCheckIn, loadRegistration, registrationView } from '../../workspace/registrations';

export default defineHandler('undoCheckIn', async (ctx) => {
  const { tournamentId, registrationId } = ctx.request.pathParams;
  const tournament = await loadTournament(ctx, tournamentId);
  const registration = await loadRegistration(ctx, tournamentId, registrationId);
  const day = queryString(ctx, 'dateKey') ?? (await todayKey(ctx, tournament));
  const current = await getCheckIn(ctx, tournamentId, day, registrationId);
  assertVersion(ctx.ifMatch, current?.ver ?? 0);
  if (current) {
    await transaction(ctx.deps.table)
      .delete(keys.checkIn(tournamentId, day, registrationId), { condition: '#ver = :ver', names: { '#ver': 'ver' }, values: { ':ver': current.ver } }, () =>
        errors.preconditionFailed('The check-in changed since it was read.'),
      )
      .commit();
  }
  return json(200, registrationView(registration, null), { etag: etag(0) });
});
