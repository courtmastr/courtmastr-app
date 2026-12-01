import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { json, pageLimit, queryString } from '../../handler-support';
import { loadTournament } from '../../matches/support';
import { categoryToApi, offsetPage } from '../../views/workspace';
import { isListedCategory } from '../../workspace/registrations';

export default defineHandler('listCategories', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  await loadTournament(ctx, tournamentId);
  const categories = (await ctx.deps.repos.categories.list(tournamentId)).filter(isListedCategory).sort(
    (a, b) => (a.order ?? Number.MAX_SAFE_INTEGER) - (b.order ?? Number.MAX_SAFE_INTEGER) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  );
  const page = offsetPage(categories, queryString(ctx, 'cursor'), pageLimit(ctx));
  const result: Schema<'CategoryPage'> = { items: page.items.map(categoryToApi), nextCursor: page.nextCursor };
  return json(200, result);
});
