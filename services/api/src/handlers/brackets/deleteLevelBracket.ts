import { defineHandler } from '../../context';
import { deleteLevelBracket } from '../../matches/bracket-service';
import { noContent } from '../../matches/http';

export default defineHandler('deleteLevelBracket', async (ctx) => {
  const { tournamentId, categoryId, levelId } = ctx.request.pathParams;
  const out = noContent(ctx);
  await deleteLevelBracket(ctx, { tournamentId, categoryId, levelId, respond: out.respond });
  return out.response;
});
