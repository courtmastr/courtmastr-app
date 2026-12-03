// PATCH /me/notification-preferences: merges the master switch and per-type switches.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body, liveCallerUserId, json } from '../../handler-support';
import { preferencesToApi, updatePreferences } from '../../workspace/devices';

export default defineHandler('updateMyNotificationPreferences', async (ctx) =>
  json(200, preferencesToApi(await updatePreferences(ctx, await liveCallerUserId(ctx), body<Schema<'NotificationPreferencesUpdate'>>(ctx)))),
);
