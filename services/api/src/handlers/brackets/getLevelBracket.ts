import { defineHandler } from '../../context';
import { scopeOf } from '../../data/bracket/scope';
import { json } from '../../handler-support';
import { loadBracketView } from '../../matches/bracket-service';
import { etag, notModified } from '../../middleware/conditional';

export default defineHandler('getLevelBracket', async (ctx) => {
  const { tournamentId, categoryId, levelId } = ctx.request.pathParams;
  const bracket = await loadBracketView(ctx, tournamentId, scopeOf(categoryId, levelId));
  const version = bracket.version ?? 0;
  if (notModified(ctx.request, version)) return { status: 304, headers: { etag: etag(version) } };
  return json(200, bracket, { etag: etag(version) });
});
