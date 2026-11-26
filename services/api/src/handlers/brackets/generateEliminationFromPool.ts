// POST /categories/{c}/elimination: elimination stage from pool standings (COR-03, pool -> elimination).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body } from '../../handler-support';
import { generateEliminationFromPool } from '../../matches/bracket-service';
import { bracketResponder } from '../../matches/http';

export default defineHandler('generateEliminationFromPool', async (ctx) => {
  const { tournamentId, categoryId } = ctx.request.pathParams;
  const out = bracketResponder(ctx, 201);
  await generateEliminationFromPool(ctx, { tournamentId, categoryId, request: body<Schema<'EliminationFromPoolRequest'>>(ctx), respond: out.respond });
  return out.response();
});
