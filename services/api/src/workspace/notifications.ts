// In-app notifications (DDB section 1): USER#u / NOTIF#<createdAt>#<id>, newest first (AP15), expired by TTL after 90
// days (Q7 default). Only the server creates them: commands (announceMatch) and the push consumer's derived alerts
// (next up, schedule change, check-in open). The owner reads, marks read and deletes.
import type { Schema } from '@courtmastr/api-types';
import type { RequestContext } from '../context';
import { gsiKeys, keys } from '../data/keys';
import type { Repositories } from '../data/repositories';
import type { Item } from '../data/table';
import { errors } from '../http/problem';
import { withoutKeys } from './common';

export const NOTIFICATION_TTL_DAYS = 90;
/** markAllNotificationsRead touches at most this many unread notifications (AP15 bound). */
export const READ_ALL_LIMIT = 50;

export interface NotificationRecord {
  readonly id: string;
  readonly userId: string;
  /** Stored as `notificationType`: the item's `type` attribute is the entity name (DDB section 0). */
  readonly notificationType: Schema<'NotificationType'>;
  readonly title: string;
  readonly message: string;
  readonly data?: Record<string, unknown>;
  readonly read: boolean;
  readonly createdAt: string;
  /** Epoch seconds; the table TTL attribute. */
  readonly expiresAt: number;
}

export interface NotificationInput {
  readonly type: Schema<'NotificationType'>;
  readonly title: string;
  readonly message: string;
  readonly data?: Record<string, unknown>;
}

/** The item of a new notification, for a Put inside the command's transaction. */
export const notificationItem = (ctx: RequestContext, userId: string, input: NotificationInput): Item =>
  buildNotificationItem(ctx.now, ctx.deps.ids.next(), userId, input);

/** The same item without a request (stream consumers that derive alerts, e.g. next up). */
export const buildNotificationItem = (now: Date, notificationId: string, userId: string, input: NotificationInput): Item => {
  const createdAt = now.toISOString();
  const record: NotificationRecord = {
    id: notificationId,
    userId,
    notificationType: input.type,
    title: input.title,
    message: input.message,
    ...(input.data ? { data: input.data } : {}),
    read: false,
    createdAt,
    expiresAt: Math.floor(now.getTime() / 1000) + NOTIFICATION_TTL_DAYS * 86_400,
  };
  return { ...keys.notification(userId, createdAt, notificationId), type: 'Notification', ...record };
};

export const notificationToApi = (n: NotificationRecord): Schema<'Notification'> => ({
  id: n.id,
  userId: n.userId,
  type: n.notificationType,
  title: n.title,
  message: n.message,
  ...(n.data ? { data: n.data } : {}),
  read: n.read,
  createdAt: n.createdAt,
});

interface NotificationRow {
  readonly record: NotificationRecord;
  readonly key: { PK: string; SK: string };
}

const toRow = (item: Item): NotificationRow => ({ record: withoutKeys(item) as unknown as NotificationRecord, key: { PK: String(item.PK), SK: String(item.SK) } });

/** Every live notification of the user, newest first (TTL deletes can lag, so expired items are filtered out). */
export const listNotificationRows = async (ctx: RequestContext, userId: string): Promise<NotificationRow[]> => {
  const items = await ctx.deps.table.queryAll({
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
    FilterExpression: 'expiresAt > :now',
    ExpressionAttributeValues: { ':pk': gsiKeys.userPartition(userId), ':prefix': keys.notificationPrefix, ':now': Math.floor(ctx.now.getTime() / 1000) },
    ScanIndexForward: false,
    ConsistentRead: true,
  });
  return items.map(toRow);
};

const findNotification = async (ctx: RequestContext, userId: string, notificationId: string): Promise<NotificationRow> => {
  const row = (await listNotificationRows(ctx, userId)).find((r) => r.record.id === notificationId);
  if (!row) throw errors.notFound('NOTIFICATION_NOT_FOUND', 'Notification not found.');
  return row;
};

export const markNotificationRead = async (ctx: RequestContext, userId: string, notificationId: string): Promise<void> => {
  const row = await findNotification(ctx, userId, notificationId);
  if (row.record.read) return;
  await ctx.deps.table.update({ Key: row.key, UpdateExpression: 'SET #read = :true', ExpressionAttributeNames: { '#read': 'read' }, ExpressionAttributeValues: { ':true': true } });
};

export const markAllNotificationsRead = async (ctx: RequestContext, userId: string): Promise<number> => {
  const unread = (await listNotificationRows(ctx, userId)).filter((r) => !r.record.read).slice(0, READ_ALL_LIMIT);
  for (const row of unread) {
    await ctx.deps.table.update({ Key: row.key, UpdateExpression: 'SET #read = :true', ExpressionAttributeNames: { '#read': 'read' }, ExpressionAttributeValues: { ':true': true } });
  }
  return unread.length;
};

export const deleteNotification = async (ctx: RequestContext, userId: string, notificationId: string): Promise<void> => {
  const row = await findNotification(ctx, userId, notificationId);
  await ctx.deps.table.delete({ Key: row.key });
};

/** The users linked to the players of these registrations (TournamentPlayer.userId), de-duplicated. */
export const usersOfRegistrations = async (repos: Repositories, tournamentId: string, registrationIds: readonly (string | null | undefined)[]): Promise<string[]> => {
  const ids = [...new Set(registrationIds.filter((r): r is string => Boolean(r)))];
  const registrations = (await Promise.all(ids.map((r) => repos.registrations.get(tournamentId, r)))).filter((r) => r !== null);
  const playerIds = registrations.flatMap((r) => [r.playerId, r.partnerPlayerId]).filter((p): p is string => Boolean(p));
  const players = await Promise.all([...new Set(playerIds)].map((p) => repos.players.get(tournamentId, p)));
  return [...new Set(players.map((p) => p?.userId).filter((u): u is string => typeof u === 'string' && u.length > 0))];
};
