// POST /categories (E6 prerequisite): the category a bracket is generated for.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import type { CategoryRecord } from '../../data/repositories';
import { body, json, nowIso, withIdempotency } from '../../handler-support';
import { loadTournament } from '../../matches/support';
import { etag } from '../../middleware/conditional';
import { categoryToApi } from '../../views/workspace';

export default defineHandler('createCategory', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  const input = body<Schema<'CategoryCreate'>>(ctx);
  await loadTournament(ctx, tournamentId);
  const now = nowIso(ctx);
  const record: CategoryRecord = {
    ...input,
    id: ctx.deps.ids.next(),
    tournamentId,
    seedingEnabled: input.seedingEnabled ?? false,
    status: 'setup',
    poolQualifiedRegistrationIds: [],
    ver: 1,
    createdAt: now,
    updatedAt: now,
  } as CategoryRecord;
  const response = json(201, categoryToApi(record), { etag: etag(record.ver), location: `/v1/tournaments/${tournamentId}/categories/${record.id}` });
  await ctx.deps.repos.categories.create(record, withIdempotency(ctx, response));
  return response;
});
