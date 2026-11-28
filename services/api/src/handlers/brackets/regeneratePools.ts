// POST /categories/{c}/bracket/pools/regenerate: only before any pool match started.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body } from '../../handler-support';
import { generateCategoryBracket } from '../../matches/bracket-service';
import { bracketResponder } from '../../matches/http';

export default defineHandler('regeneratePools', async (ctx) => {
  const { tournamentId, categoryId } = ctx.request.pathParams;
  const out = bracketResponder(ctx, 200);
  await generateCategoryBracket(ctx, { tournamentId, categoryId, request: body<Schema<'BracketGenerationRequest'>>(ctx), respond: out.respond }, { regenerate: true });
  return out.response();
});
