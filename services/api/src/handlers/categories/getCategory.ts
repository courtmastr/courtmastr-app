import { defineHandler } from '../../context';
import { json } from '../../handler-support';
import { loadCategory } from '../../matches/support';
import { etag, notModified } from '../../middleware/conditional';
import { categoryToApi } from '../../views/workspace';

export default defineHandler('getCategory', async (ctx) => {
  const { tournamentId, categoryId } = ctx.request.pathParams;
  const category = await loadCategory(ctx, tournamentId, categoryId);
  if (notModified(ctx.request, category.ver)) return { status: 304, headers: { etag: etag(category.ver) } };
  return json(200, categoryToApi(category), { etag: etag(category.ver) });
});
