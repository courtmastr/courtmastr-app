// POST /categories/{c}/levels/{l}/bracket: a level bracket in its own scope S#<c>#<l>.
import { defineHandler } from '../../context';
import { generateLevelBracket } from '../../matches/bracket-service';
import { bracketResponder } from '../../matches/http';

export default defineHandler('generateLevelBracket', async (ctx) => {
  const { tournamentId, categoryId, levelId } = ctx.request.pathParams;
  const out = bracketResponder(ctx, 201);
  await generateLevelBracket(ctx, { tournamentId, categoryId, levelId, respond: out.respond });
  return out.response();
});
