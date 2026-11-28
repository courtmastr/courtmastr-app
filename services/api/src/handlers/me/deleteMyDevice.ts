// DELETE /me/devices/{deviceId}: sign-out; the push consumer deletes the SNS endpoint from the stream REMOVE.
import { defineHandler } from '../../context';
import { callerUserId, json } from '../../handler-support';
import { deleteDevice } from '../../workspace/devices';

export default defineHandler('deleteMyDevice', async (ctx) => {
  await deleteDevice(ctx, callerUserId(ctx), ctx.request.pathParams.deviceId);
  return json(204, undefined);
});
