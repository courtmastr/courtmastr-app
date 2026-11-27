// PATCH /me/notification-preferences: merges the master switch and per-type switches.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body, callerUserId, json } from '../../handler-support';
import { preferencesToApi, updatePreferences } from '../../workspace/devices';

export default defineHandler('updateMyNotificationPreferences', async (ctx) =>
  json(200, preferencesToApi(await updatePreferences(ctx, callerUserId(ctx), body<Schema<'NotificationPreferencesUpdate'>>(ctx)))),
);
