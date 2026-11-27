// GET /me/matches: the caller's matches across tournaments, with queue rank and start estimate (mobile MVP).
import { defineHandler } from '../../context';
import { callerUserId, json, pageLimit, queryString } from '../../handler-support';
import { offsetPage } from '../../views/workspace';
import { listMyMatches, type MyMatchStatus } from '../../workspace/my-matches';

export default defineHandler('listMyMatches', async (ctx) => {
  const userId = callerUserId(ctx);
  const status = (queryString(ctx, 'status') ?? 'upcoming') as MyMatchStatus;
  const items = await listMyMatches(ctx, userId, status, queryString(ctx, 'tournamentId'));
  const page = offsetPage(items, queryString(ctx, 'cursor'), pageLimit(ctx));
  return json(200, { items: page.items, nextCursor: page.nextCursor }, { 'cache-control': 'private, no-store' });
});
