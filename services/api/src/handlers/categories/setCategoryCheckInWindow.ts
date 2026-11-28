// PUT /tournaments/{tournamentId}/categories/{categoryId}/check-in-window: opens or closes category check-in.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import type { CategoryRecord } from '../../data/repositories';
import { body, json } from '../../handler-support';
import { etag } from '../../middleware/conditional';
import { categoryToApi } from '../../views/workspace';
import { categoryNotFound } from '../../workspace/categories';
import { mutateItem } from '../../workspace/common';

export default defineHandler('setCategoryCheckInWindow', async (ctx) => {
  const { tournamentId, categoryId } = ctx.request.pathParams;
  const { open } = body<Schema<'CheckInWindowUpdate'>>(ctx);
  const { response } = await mutateItem<CategoryRecord>(ctx, {
    key: keys.category(tournamentId, categoryId),
    load: () => ctx.deps.repos.categories.get(tournamentId, categoryId),
    notFound: categoryNotFound,
    build: () => ({
      changes: open ? { checkInOpen: true, checkInClosedAt: null } : { checkInOpen: false, checkInClosedAt: ctx.now.toISOString() },
      respond: (next) => json(200, categoryToApi(next), { etag: etag(next.ver) }),
    }),
  });
  return response;
});
