// PUT /me/devices/{deviceId}: registers or refreshes the caller's push device (mobile MVP). 201 on first sight.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body, liveCallerUserId, json } from '../../handler-support';
import { deviceToApi, putDevice } from '../../workspace/devices';

export default defineHandler('putMyDevice', async (ctx) => {
  const userId = await liveCallerUserId(ctx);
  const { device, created } = await putDevice(ctx, userId, ctx.request.pathParams.deviceId, body<Schema<'DeviceRegistration'>>(ctx));
  return json(created ? 201 : 200, deviceToApi(device));
});
