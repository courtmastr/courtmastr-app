// GET /me/notifications: the caller's notifications, newest first (AP15); unreadOnly narrows to unread ones.
import { defineHandler } from '../../context';
import { callerUserId, json, pageLimit, queryFlag, queryString } from '../../handler-support';
import { offsetPage } from '../../views/workspace';
import { listNotificationRows, notificationToApi } from '../../workspace/notifications';

export default defineHandler('listMyNotifications', async (ctx) => {
  const userId = callerUserId(ctx);
  const unreadOnly = queryFlag(ctx, 'unreadOnly');
  const rows = (await listNotificationRows(ctx, userId)).filter((r) => !unreadOnly || !r.record.read);
  const page = offsetPage(rows, queryString(ctx, 'cursor'), pageLimit(ctx));
  return json(200, { items: page.items.map((r) => notificationToApi(r.record)), nextCursor: page.nextCursor });
});
