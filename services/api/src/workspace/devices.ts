// Push devices and alert preferences (mobile MVP). A device is USER#u / DEVICE#d: the app's install id, the platform
// push token (write-only) and, once the push consumer has created it, the SNS platform endpoint ARN. Preferences are
// USER#u / NOTIFPREFS; a missing item means the defaults (every alert on). Neither is ever read by another user.
import type { Schema } from '@courtmastr/api-types';
import type { RequestContext } from '../context';
import { gsiKeys, keys } from '../data/keys';
import type { Item } from '../data/table';
import { withoutKeys } from './common';

/** A device the app has not refreshed for this long lapses (table TTL). */
export const DEVICE_TTL_DAYS = 180;
/** Devices per user; registering one more removes the least recently refreshed. */
export const MAX_DEVICES = 10;

export type DevicePlatform = Schema<'DevicePlatform'>;
export type NotificationType = Schema<'NotificationType'>;

export interface DeviceRecord {
  readonly deviceId: string;
  readonly userId: string;
  readonly platform: DevicePlatform;
  readonly pushToken: string;
  readonly apnsSandbox: boolean;
  readonly appVersion?: string;
  readonly locale?: string;
  /** Set by the push consumer; kept across refreshes while the token is unchanged. */
  readonly endpointArn?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Epoch seconds; the table TTL attribute. */
  readonly expiresAt: number;
}

export const deviceToApi = (d: DeviceRecord): Schema<'Device'> => ({
  deviceId: d.deviceId,
  platform: d.platform,
  apnsSandbox: d.apnsSandbox,
  appVersion: d.appVersion ?? null,
  locale: d.locale ?? null,
  createdAt: d.createdAt,
  updatedAt: d.updatedAt,
  expiresAt: new Date(d.expiresAt * 1000).toISOString(),
});

const toDevice = (item: Item): DeviceRecord => withoutKeys(item) as unknown as DeviceRecord;

/** The user's live devices (TTL deletes can lag, so expired items are filtered out). */
export const listDevices = async (ctx: Pick<RequestContext, 'deps'>, userId: string, nowMs: number): Promise<DeviceRecord[]> => {
  const items = await ctx.deps.table.queryAll({
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
    ExpressionAttributeValues: { ':pk': gsiKeys.userPartition(userId), ':prefix': keys.devicePrefix },
    ConsistentRead: true,
  });
  return items.map(toDevice).filter((d) => d.expiresAt > Math.floor(nowMs / 1000));
};

/**
 * Upserts the device. The SNS endpoint survives a refresh with the same token; a new token drops it, and the push
 * consumer deletes the old endpoint when it sees the change. Returns whether the device is new.
 */
export const putDevice = async (
  ctx: RequestContext,
  userId: string,
  deviceId: string,
  input: Schema<'DeviceRegistration'>,
): Promise<{ device: DeviceRecord; created: boolean }> => {
  const now = ctx.now.toISOString();
  const existing = await ctx.deps.table.get(keys.device(userId, deviceId), { consistent: true });
  const previous = existing ? toDevice(existing) : null;
  const apnsSandbox = input.platform === 'ios' && input.apnsSandbox === true;
  const sameEndpoint = previous !== null && previous.pushToken === input.pushToken && previous.platform === input.platform && previous.apnsSandbox === apnsSandbox;
  const device: DeviceRecord = {
    deviceId,
    userId,
    platform: input.platform,
    pushToken: input.pushToken,
    apnsSandbox,
    ...(input.appVersion ? { appVersion: input.appVersion } : {}),
    ...(input.locale ? { locale: input.locale } : {}),
    ...(sameEndpoint && previous?.endpointArn ? { endpointArn: previous.endpointArn } : {}),
    createdAt: previous?.createdAt ?? now,
    updatedAt: now,
    expiresAt: Math.floor(ctx.now.getTime() / 1000) + DEVICE_TTL_DAYS * 86_400,
  };
  await ctx.deps.table.put({ Item: { ...keys.device(userId, deviceId), type: 'Device', ...device } });
  if (!previous) {
    // Keep the newest MAX_DEVICES: the oldest refreshes go (their endpoints are deleted by the push consumer).
    const others = (await listDevices(ctx, userId, ctx.now.getTime())).filter((d) => d.deviceId !== deviceId);
    const excess = others.length + 1 - MAX_DEVICES;
    if (excess > 0) {
      const stale = [...others].sort((a, b) => a.updatedAt.localeCompare(b.updatedAt)).slice(0, excess);
      for (const d of stale) await ctx.deps.table.delete({ Key: keys.device(userId, d.deviceId) });
    }
  }
  return { device, created: previous === null };
};

export const deleteDevice = async (ctx: RequestContext, userId: string, deviceId: string): Promise<void> => {
  await ctx.deps.table.delete({ Key: keys.device(userId, deviceId) });
};

// ------------------------------------------------------------------ preferences

export const NOTIFICATION_TYPES: readonly NotificationType[] = [
  'match_ready',
  'match_next_up',
  'match_completed',
  'schedule_change',
  'check_in_open',
  'registration_approved',
  'announcement',
];

export interface NotificationPreferencesRecord {
  readonly push: boolean;
  readonly types: Partial<Record<NotificationType, boolean>>;
  readonly updatedAt: string | null;
}

const DEFAULT_PREFERENCES: NotificationPreferencesRecord = { push: true, types: {}, updatedAt: null };

export const preferencesToApi = (p: NotificationPreferencesRecord): Schema<'NotificationPreferences'> => ({
  push: p.push,
  types: Object.fromEntries(NOTIFICATION_TYPES.map((t) => [t, p.types[t] !== false])) as Schema<'NotificationTypeSettings'>,
  updatedAt: p.updatedAt,
});

export const loadPreferences = async (ctx: Pick<RequestContext, 'deps'>, userId: string): Promise<NotificationPreferencesRecord> => {
  const item = await ctx.deps.table.get(keys.notificationPreferences(userId), { consistent: true });
  if (!item) return DEFAULT_PREFERENCES;
  return { push: item.push !== false, types: (item.types as NotificationPreferencesRecord['types'] | undefined) ?? {}, updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : null };
};

/** Merges the update; only the known NotificationType keys are stored (the request schema is closed). */
export const updatePreferences = async (ctx: RequestContext, userId: string, update: Schema<'NotificationPreferencesUpdate'>): Promise<NotificationPreferencesRecord> => {
  const current = await loadPreferences(ctx, userId);
  const types: Partial<Record<NotificationType, boolean>> = { ...current.types };
  for (const t of NOTIFICATION_TYPES) {
    const value = update.types?.[t];
    if (typeof value === 'boolean') types[t] = value;
  }
  const next: NotificationPreferencesRecord = { push: update.push ?? current.push, types, updatedAt: ctx.now.toISOString() };
  await ctx.deps.table.put({ Item: { ...keys.notificationPreferences(userId), type: 'NotificationPreferences', userId, ...next } });
  return next;
};

/** Whether a push of this notification type may go to the user. */
export const pushAllowed = (prefs: NotificationPreferencesRecord, type: NotificationType): boolean => prefs.push && prefs.types[type] !== false;
