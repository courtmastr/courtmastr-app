// DELETE /tournaments/{tournamentId}/categories/{categoryId}: deletes the bracket (refused while matches are in
// progress or level brackets exist), then the category, then its registrations and level items (204).
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import { transaction } from '../../data/transaction';
import { json, withIdempotency } from '../../handler-support';
import { deleteCategoryBracket } from '../../matches/bracket-service';
import { categoryNotFound, hasBracket, purgeCategoryItems } from '../../workspace/categories';
import { tournamentAudit } from '../../workspace/common';
import { assertNotLeagueCategory } from '../../workspace/registrations';

export default defineHandler('deleteCategory', async (ctx) => {
  const { tournamentId, categoryId } = ctx.request.pathParams;
  const category = await ctx.deps.repos.categories.get(tournamentId, categoryId);
  if (!category) throw categoryNotFound();
  assertNotLeagueCategory(category);
  if (hasBracket(category)) await deleteCategoryBracket(ctx, { tournamentId, categoryId, force: false, respond: () => undefined });
  const response = json(204, undefined);
  const tx = transaction(ctx.deps.table)
    .delete(keys.category(tournamentId, categoryId), { condition: 'attribute_exists(PK)' }, categoryNotFound)
    .put(tournamentAudit(ctx, tournamentId, { action: 'category_delete', entityType: 'category', entityId: categoryId, description: `Deleted category ${category.name}` }));
  withIdempotency(ctx, response)(tx);
  await tx.commit();
  await purgeCategoryItems(ctx, tournamentId, categoryId);
  return response;
});
