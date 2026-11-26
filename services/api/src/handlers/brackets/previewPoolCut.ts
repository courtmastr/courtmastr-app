// GET /categories/{c}/pool-cut: who would advance under a cut mode (read only).
import type { QualifierCutMode } from '@courtmastr/domain';
import { defineHandler } from '../../context';
import { json, queryString } from '../../handler-support';
import { previewPoolCut } from '../../matches/bracket-service';

const optionalNumber = (value: unknown): number | undefined => (typeof value === 'number' ? value : undefined);

export default defineHandler('previewPoolCut', async (ctx) => {
  const { tournamentId, categoryId } = ctx.request.pathParams;
  const mode = queryString(ctx, 'mode') as QualifierCutMode | undefined;
  const preview = await previewPoolCut(ctx, tournamentId, categoryId, {
    ...(mode ? { mode } : {}),
    ...(optionalNumber(ctx.request.query.count) !== undefined ? { count: optionalNumber(ctx.request.query.count) } : {}),
    ...(optionalNumber(ctx.request.query.perPool) !== undefined ? { perPool: optionalNumber(ctx.request.query.perPool) } : {}),
  });
  return json(200, preview);
});
