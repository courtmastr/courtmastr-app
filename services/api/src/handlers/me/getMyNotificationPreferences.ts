// GET /me/notification-preferences: push alert switches (defaults until the first PATCH).
import { defineHandler } from '../../context';
import { callerUserId, json } from '../../handler-support';
import { loadPreferences, preferencesToApi } from '../../workspace/devices';

export default defineHandler('getMyNotificationPreferences', async (ctx) => json(200, preferencesToApi(await loadPreferences(ctx, callerUserId(ctx)))));
