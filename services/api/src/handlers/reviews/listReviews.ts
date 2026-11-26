// GET /reviews (platform admin): every status (or one), newest first, filtered by tournament and featured flag.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { json, pageLimit, queryString } from '../../handler-support';
import { offsetPage } from '../../workspace/orgs';
import { REVIEW_STATUSES, reviewToApi, reviewsByStatus } from '../../workspace/reviews';

export default defineHandler('listReviews', async (ctx) => {
  const status = queryString(ctx, 'status') as Schema<'ReviewStatus'> | undefined;
  const tournamentId = queryString(ctx, 'tournamentId');
  const isFeatured = ctx.request.query.isFeatured;
  const all = (await Promise.all((status ? [status] : REVIEW_STATUSES).map((s) => reviewsByStatus(ctx, s))))
    .flat()
    .filter((r) => (tournamentId ? r.tournamentId === tournamentId : true) && (typeof isFeatured === 'boolean' ? r.isFeatured === isFeatured : true))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  const page = offsetPage(all, queryString(ctx, 'cursor'), pageLimit(ctx));
  const result: Schema<'ReviewRecordPage'> = { items: page.items.map(reviewToApi), nextCursor: page.nextCursor };
  return json(200, result);
});
