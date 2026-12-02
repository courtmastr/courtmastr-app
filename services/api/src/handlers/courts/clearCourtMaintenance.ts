// DELETE /tournaments/{tournamentId}/courts/{courtId}/maintenance: returns the court to rotation (audited).
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import type { CourtRecord } from '../../data/repositories';
import { json } from '../../handler-support';
import { errors } from '../../http/problem';
import { courtToApi } from '../../matches/courts';
import { etag } from '../../middleware/conditional';
import { mutateItem, tournamentAudit } from '../../workspace/common';
import { maintenanceVenueOf } from '../../workspace/venues';

export default defineHandler('clearCourtMaintenance', async (ctx) => {
  const { tournamentId, courtId } = ctx.request.pathParams;
  const venueId = await maintenanceVenueOf(ctx, tournamentId);
  const current = await ctx.deps.repos.courts.get(venueId, courtId);
  if (current && current.status !== 'maintenance') return json(200, courtToApi(current, tournamentId), { etag: etag(current.ver) });
  const { response } = await mutateItem<CourtRecord>(ctx, {
    key: keys.court(venueId, courtId),
    load: () => ctx.deps.repos.courts.get(venueId, courtId),
    notFound: () => errors.notFound('COURT_NOT_FOUND', 'Court not found.'),
    build: (court) => {
      if (court.status !== 'maintenance') throw errors.conflict('COURT_NOT_IN_MAINTENANCE', 'The court left maintenance concurrently.');
      return {
        changes: { status: 'available', maintenanceReason: null },
        decorate: (tx) => tx.put(tournamentAudit(ctx, tournamentId, { action: 'court_maintenance_clear', entityType: 'court', entityId: courtId, description: `${court.name} back in rotation` })),
        respond: (next) => json(200, courtToApi(next, tournamentId), { etag: etag(next.ver) }),
      };
    },
  });
  return response;
});
