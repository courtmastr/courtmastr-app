// POST /categories/{c}/bracket (COR-02/03): server-side generation through brackets-manager (ARCH-02).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body } from '../../handler-support';
import { generateCategoryBracket } from '../../matches/bracket-service';
import { bracketResponder } from '../../matches/http';

export default defineHandler('generateBracket', async (ctx) => {
  const { tournamentId, categoryId } = ctx.request.pathParams;
  const out = bracketResponder(ctx, 201);
  await generateCategoryBracket(ctx, { tournamentId, categoryId, request: body<Schema<'BracketGenerationRequest'>>(ctx), respond: out.respond }, { regenerate: false });
  return out.response();
});
