// POST /categories/{c}/levels: level plan from completed pools; dryRun returns the plan without writing.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body, json, withIdempotency } from '../../handler-support';
import { generateLevels } from '../../matches/level-service';

export default defineHandler('generateLevels', async (ctx) => {
  const { tournamentId, categoryId } = ctx.request.pathParams;
  const request = body<Schema<'LevelGenerationRequest'>>(ctx);
  const { plan, commit } = await generateLevels(ctx, tournamentId, categoryId, request);
  const response = json(200, plan);
  if (!plan.dryRun) await commit(withIdempotency(ctx, response));
  return response;
});
