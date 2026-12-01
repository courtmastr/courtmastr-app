// POST /orgs/{orgId}/venues/{venueId}/courts (spec 03): a court at the venue; numbers are unique per venue.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import type { CourtRecord } from '../../data/repositories';
import { body, json, nowIso, withIdempotency } from '../../handler-support';
import { errors } from '../../http/problem';
import { venueCourtToApi } from '../../matches/courts';
import { etag } from '../../middleware/conditional';
import { loadOrgVenue } from '../../workspace/venues';

export default defineHandler('createVenueCourt', async (ctx) => {
  const { orgId, venueId } = ctx.request.pathParams;
  const input = body<Schema<'VenueCourtCreate'>>(ctx);
  await loadOrgVenue(ctx, orgId, venueId);
  const clash = (await ctx.deps.repos.courts.list(venueId)).find((c) => c.number === input.number);
  if (clash) throw errors.conflict('COURT_NUMBER_TAKEN', `Court number ${String(input.number)} is already used by ${clash.name}.`);
  const now = nowIso(ctx);
  const record: CourtRecord = { id: ctx.deps.ids.next(), venueId, name: input.name, number: input.number, status: 'available', ver: 1, createdAt: now, updatedAt: now };
  const response = json(201, venueCourtToApi(record), { etag: etag(record.ver), location: `/v1/orgs/${orgId}/venues/${venueId}/courts/${record.id}` });
  await ctx.deps.repos.courts.create(record, withIdempotency(ctx, response));
  return response;
});
