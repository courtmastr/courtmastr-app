// PUT /tournaments/{tournamentId}/courts/{courtId}/maintenance: takes an idle court out of rotation (audited).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import type { CourtRecord } from '../../data/repositories';
import { body, json } from '../../handler-support';
import { errors } from '../../http/problem';
import { courtToApi } from '../../matches/courts';
import { etag } from '../../middleware/conditional';
import { cleanText, mutateItem, tournamentAudit } from '../../workspace/common';
import { maintenanceVenueOf } from '../../workspace/venues';

export default defineHandler('setCourtMaintenance', async (ctx) => {
  const { tournamentId, courtId } = ctx.request.pathParams;
  const venueId = await maintenanceVenueOf(ctx, tournamentId);
  const reason = cleanText(body<Schema<'CourtMaintenanceRequest'> | undefined>(ctx)?.reason ?? '', 300);
  const { response } = await mutateItem<CourtRecord>(ctx, {
    key: keys.court(venueId, courtId),
    load: () => ctx.deps.repos.courts.get(venueId, courtId),
    notFound: () => errors.notFound('COURT_NOT_FOUND', 'Court not found.'),
    build: (court) => {
      if (court.currentMatch || court.onDeck || court.status === 'in_use') throw errors.conflict('COURT_IN_USE', 'Release the match on this court (and undo its call) before maintenance.');
      return {
        changes: { status: 'maintenance', maintenanceReason: reason || null },
        extraCondition: 'attribute_not_exists(currentMatch) AND attribute_not_exists(onDeck)',
        decorate: (tx) =>
          tx.put(tournamentAudit(ctx, tournamentId, { action: 'court_maintenance_set', entityType: 'court', entityId: courtId, description: `${court.name} in maintenance${reason ? `: ${reason}` : ''}` })),
        respond: (next) => json(200, courtToApi(next, tournamentId), { etag: etag(next.ver) }),
      };
    },
  });
  return response;
});
