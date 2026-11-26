// DELETE /categories/{c}/bracket[?force=true]: removes every bracket record and MatchState of the category scope.
import { defineHandler } from '../../context';
import { deleteCategoryBracket } from '../../matches/bracket-service';
import { noContent } from '../../matches/http';

export default defineHandler('deleteBracket', async (ctx) => {
  const { tournamentId, categoryId } = ctx.request.pathParams;
  const out = noContent(ctx);
  await deleteCategoryBracket(ctx, { tournamentId, categoryId, force: ctx.request.query.force === true, respond: out.respond });
  return out.response;
});
