// DELETE /me/notifications/{notificationId}.
import { defineHandler } from '../../context';
import { callerUserId, json } from '../../handler-support';
import { deleteNotification } from '../../workspace/notifications';

export default defineHandler('deleteNotification', async (ctx) => {
  await deleteNotification(ctx, callerUserId(ctx), ctx.request.pathParams.notificationId);
  return json(204, undefined);
});
