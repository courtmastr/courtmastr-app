// DELETE /orgs/{orgId}/venues/{venueId}/courts/{courtId} (spec 03): 409 COURT_IN_USE while any tournament has a
// match on it, conditioned on the court item so an assignment racing the delete cannot strand a match.
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import { transaction } from '../../data/transaction';
import { json } from '../../handler-support';
import { errors } from '../../http/problem';
import { orgAudit } from '../../workspace/common';
import { loadOrgVenue } from '../../workspace/venues';

export default defineHandler('deleteVenueCourt', async (ctx) => {
  const { orgId, venueId, courtId } = ctx.request.pathParams;
  await loadOrgVenue(ctx, orgId, venueId);
  const court = await ctx.deps.repos.courts.get(venueId, courtId);
  if (!court) throw errors.notFound('COURT_NOT_FOUND', 'Court not found.');
  const inUse = (): Error => errors.conflict('COURT_IN_USE', 'A match is assigned to this court; release it first.');
  if (court.currentMatch || court.onDeck || court.status === 'in_use') throw inUse();
  await transaction(ctx.deps.table)
    .delete(keys.court(venueId, courtId), { condition: 'attribute_exists(PK) AND attribute_not_exists(currentMatch) AND attribute_not_exists(onDeck) AND #status <> :inUse', names: { '#status': 'status' }, values: { ':inUse': 'in_use' } }, inUse)
    .put(orgAudit(ctx, orgId, { action: 'venue_court_delete', entityType: 'court', entityId: courtId, description: `Deleted ${court.name} at venue ${venueId}`, metadata: { venueId } }))
    .commit();
  return json(204, undefined);
});
