// GET /me/registrations: registrations of the roster entries linked to the caller (USER#u/TPLAYER# links, then the
// AP7 RegLink index), newest first.
import { defineHandler } from '../../context';
import { callerUserId, json, pageLimit, queryString, userPrincipal } from '../../handler-support';
import { offsetPage } from '../../views/workspace';
import { linkedRegistrations } from '../../workspace/my-matches';
import { autoLinkQuietly } from '../../workspace/player-links';
import { registrationView } from '../../workspace/registrations';

export default defineHandler('listMyRegistrations', async (ctx) => {
  const userId = callerUserId(ctx);
  await autoLinkQuietly(ctx, userId, userPrincipal(ctx).email);
  const all = (await linkedRegistrations(ctx, userId)).sort((a, b) => b.registeredAt.localeCompare(a.registeredAt));
  const page = offsetPage(all, queryString(ctx, 'cursor'), pageLimit(ctx));
  return json(200, { items: page.items.map((r) => registrationView(r, null)), nextCursor: page.nextCursor });
});
