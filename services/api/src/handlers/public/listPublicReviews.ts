// GET /public/reviews: approved reviews only (GSI2 REVIEW#approved), optionally featured or of one tournament. No
// submitter identity (SEC-09).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { json, pageLimit, queryString } from '../../handler-support';
import { offsetPage } from '../../workspace/orgs';
import { publicReviewToApi, reviewsByStatus } from '../../workspace/reviews';

export default defineHandler('listPublicReviews', async (ctx) => {
  const featured = ctx.request.query.featured;
  const tournamentId = queryString(ctx, 'tournamentId');
  const reviews = (await reviewsByStatus(ctx, 'approved')).filter((r) => (featured === true ? r.isFeatured : true) && (tournamentId ? r.tournamentId === tournamentId : true));
  const page = offsetPage(reviews, queryString(ctx, 'cursor'), pageLimit(ctx));
  const result: Schema<'PublicReviewPage'> = { items: page.items.map(publicReviewToApi), nextCursor: page.nextCursor };
  return json(200, result);
});
