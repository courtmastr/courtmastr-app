// GET /me/matches: the caller's matches across tournaments, with queue rank and start estimate (mobile MVP).
import { defineHandler } from '../../context';
import { callerUserId, json, pageLimit, queryString, userPrincipal } from '../../handler-support';
import { offsetPage } from '../../views/workspace';
import { listMyMatches, type MyMatchStatus } from '../../workspace/my-matches';
import { autoLinkQuietly } from '../../workspace/player-links';

export default defineHandler('listMyMatches', async (ctx) => {
  const userId = callerUserId(ctx);
  // Entries the organizer added after sign-in link on the next read (PD-2).
  await autoLinkQuietly(ctx, userId, userPrincipal(ctx).email);
  const status = (queryString(ctx, 'status') ?? 'upcoming') as MyMatchStatus;
  const items = await listMyMatches(ctx, userId, status, queryString(ctx, 'tournamentId'));
  const page = offsetPage(items, queryString(ctx, 'cursor'), pageLimit(ctx));
  return json(200, { items: page.items, nextCursor: page.nextCursor }, { 'cache-control': 'private, no-store' });
});
