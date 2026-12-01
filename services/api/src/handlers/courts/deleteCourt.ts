// DELETE /tournaments/{tournamentId}/courts/{courtId}: 409 COURT_IN_USE while a match is assigned (conditioned on
// the court item itself, so an assignment racing the delete cannot leave a match on a deleted court).
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import { transaction } from '../../data/transaction';
import { json } from '../../handler-support';
import { errors } from '../../http/problem';
import { soleVenueOf } from '../../workspace/venues';

export default defineHandler('deleteCourt', async (ctx) => {
  const { tournamentId, courtId } = ctx.request.pathParams;
  const venueId = await soleVenueOf(ctx, tournamentId);
  const court = await ctx.deps.repos.courts.get(venueId, courtId);
  if (!court) throw errors.notFound('COURT_NOT_FOUND', 'Court not found.');
  const inUse = (): Error => errors.conflict('COURT_IN_USE', 'A match is assigned to this court; release it first.');
  if (court.currentMatch || court.onDeck || court.status === 'in_use') throw inUse();
  await transaction(ctx.deps.table)
    .delete(keys.court(venueId, courtId), { condition: 'attribute_exists(PK) AND attribute_not_exists(currentMatch) AND attribute_not_exists(onDeck) AND #status <> :inUse', names: { '#status': 'status' }, values: { ':inUse': 'in_use' } }, inUse)
    .commit();
  return json(204, undefined);
});
