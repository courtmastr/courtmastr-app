import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import type { CourtRecord } from '../../data/repositories';
import { body, json, nowIso, withIdempotency } from '../../handler-support';
import { courtToApi } from '../../matches/courts';
import { loadTournament } from '../../matches/support';
import { etag } from '../../middleware/conditional';
import { orgRequiredForRefs } from '../../workspace/common';
import { prepareClaims } from '../../workspace/external-refs';
import { venueOf } from '../../workspace/venues';

export default defineHandler('createCourt', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  const input = body<Schema<'CourtCreate'>>(ctx);
  const tournament = await loadTournament(ctx, tournamentId);
  const venueId = await venueOf(ctx, tournament);
  const now = nowIso(ctx);
  const courtId = ctx.deps.ids.next();
  const claims = input.externalRefs?.length
    ? await prepareClaims(ctx, orgRequiredForRefs(tournament.orgId), { entityType: 'court', entityId: courtId, tournamentId }, input.externalRefs)
    : () => undefined;
  const record: CourtRecord & { venueId: string } = {
    id: courtId,
    tournamentId,
    venueId,
    name: input.name,
    number: input.number,
    status: 'available',
    ...(input.externalRefs?.length ? { externalRefs: input.externalRefs } : {}),
    ver: 1,
    createdAt: now,
    updatedAt: now,
  };
  const response = json(201, courtToApi(record), { etag: etag(record.ver), location: `/v1/tournaments/${tournamentId}/courts/${record.id}` });
  await ctx.deps.repos.courts.create(record, (tx) => {
    claims(tx);
    withIdempotency(ctx, response)(tx);
  });
  return response;
});
