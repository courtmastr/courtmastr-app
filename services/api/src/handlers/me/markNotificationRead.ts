// POST /me/notifications/{notificationId}/read: idempotent (already read is a 204 too).
import { defineHandler } from '../../context';
import { callerUserId, json } from '../../handler-support';
import { markNotificationRead } from '../../workspace/notifications';

export default defineHandler('markNotificationRead', async (ctx) => {
  await markNotificationRead(ctx, callerUserId(ctx), ctx.request.pathParams.notificationId);
  return json(204, undefined);
});
