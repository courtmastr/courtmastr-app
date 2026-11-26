// POST /me/notifications/read-all: the newest unread notifications (at most 50 per call, AP15) become read.
import { defineHandler } from '../../context';
import { callerUserId, json } from '../../handler-support';
import { markAllNotificationsRead } from '../../workspace/notifications';

export default defineHandler('markAllNotificationsRead', async (ctx) => {
  await markAllNotificationsRead(ctx, callerUserId(ctx));
  return json(204, undefined);
});
