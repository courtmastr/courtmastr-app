import { defineHandler } from '../../context';
import { deleteEliminationStage } from '../../matches/bracket-service';
import { noContent } from '../../matches/http';

export default defineHandler('deleteEliminationStage', async (ctx) => {
  const { tournamentId, categoryId } = ctx.request.pathParams;
  const out = noContent(ctx);
  await deleteEliminationStage(ctx, { tournamentId, categoryId, respond: out.respond });
  return out.response;
});
