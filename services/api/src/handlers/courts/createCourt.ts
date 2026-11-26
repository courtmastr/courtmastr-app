import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import type { CourtRecord } from '../../data/repositories';
import { body, json, nowIso, withIdempotency } from '../../handler-support';
import { courtToApi } from '../../matches/courts';
import { loadTournament } from '../../matches/support';
import { etag } from '../../middleware/conditional';

export default defineHandler('createCourt', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  const input = body<Schema<'CourtCreate'>>(ctx);
  await loadTournament(ctx, tournamentId);
  const now = nowIso(ctx);
  const record: CourtRecord = { id: ctx.deps.ids.next(), tournamentId, name: input.name, number: input.number, status: 'available', ver: 1, createdAt: now, updatedAt: now };
  const response = json(201, courtToApi(record), { etag: etag(record.ver), location: `/v1/tournaments/${tournamentId}/courts/${record.id}` });
  await ctx.deps.repos.courts.create(record, withIdempotency(ctx, response));
  return response;
});
