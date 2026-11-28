import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import type { CourtRecord } from '../../data/repositories';
import { body, json, nowIso, withIdempotency } from '../../handler-support';
import { courtToApi } from '../../matches/courts';
import { loadTournament } from '../../matches/support';
import { etag } from '../../middleware/conditional';
import { assertLinkableCatalogCourt } from '../../workspace/catalog-courts';
import { orgRequiredForRefs } from '../../workspace/common';
import { prepareClaims } from '../../workspace/external-refs';

export default defineHandler('createCourt', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  const input = body<Schema<'CourtCreate'>>(ctx);
  const tournament = await loadTournament(ctx, tournamentId);
  const now = nowIso(ctx);
  const courtId = ctx.deps.ids.next();
  // A link to the org court catalogue (#230): an active catalogue court of this tournament's org, not linked twice.
  if (input.catalogCourtId) await assertLinkableCatalogCourt(ctx, tournament.orgId, input.catalogCourtId, await ctx.deps.repos.courts.list(tournamentId));
  const claims = input.externalRefs?.length
    ? await prepareClaims(ctx, orgRequiredForRefs(tournament.orgId), { entityType: 'court', entityId: courtId, tournamentId }, input.externalRefs)
    : () => undefined;
  const record: CourtRecord = {
    id: courtId,
    tournamentId,
    name: input.name,
    number: input.number,
    status: 'available',
    ...(input.externalRefs?.length ? { externalRefs: input.externalRefs } : {}),
    ...(input.catalogCourtId ? { catalogCourtId: input.catalogCourtId } : {}),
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
