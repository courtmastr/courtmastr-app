// PATCH /orgs/{orgId}/venues/{venueId}/courts/{courtId} (spec 03): rename or renumber a venue court.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import type { CourtRecord } from '../../data/repositories';
import { body, json } from '../../handler-support';
import { errors } from '../../http/problem';
import { venueCourtToApi } from '../../matches/courts';
import { etag } from '../../middleware/conditional';
import { allowListed, mutateItem, orgAudit } from '../../workspace/common';
import { loadOrgVenue } from '../../workspace/venues';

export default defineHandler('updateVenueCourt', async (ctx) => {
  const { orgId, venueId, courtId } = ctx.request.pathParams;
  await loadOrgVenue(ctx, orgId, venueId);
  const changes = allowListed(body<Schema<'CourtUpdate'>>(ctx), ['name', 'number'] as const);
  if (changes.number !== undefined) {
    const clash = (await ctx.deps.repos.courts.list(venueId)).find((c) => c.id !== courtId && c.number === changes.number);
    if (clash) throw errors.conflict('COURT_NUMBER_TAKEN', `Court number ${String(changes.number)} is already used by ${clash.name}.`);
  }
  const { response } = await mutateItem<CourtRecord>(ctx, {
    key: keys.court(venueId, courtId),
    load: () => ctx.deps.repos.courts.get(venueId, courtId),
    notFound: () => errors.notFound('COURT_NOT_FOUND', 'Court not found.'),
    build: () => ({
      changes,
      // Org organizers may edit any idle venue court by design; the audit entry keeps who changed it.
      decorate: (tx, next) => tx.put(orgAudit(ctx, orgId, { action: 'venue_court_update', entityType: 'court', entityId: courtId, description: `Updated ${next.name} at venue ${venueId}`, metadata: { venueId, changes } })),
      respond: (next) => json(200, venueCourtToApi(next), { etag: etag(next.ver) }),
    }),
  });
  return response;
});
