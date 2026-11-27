// The push consumer (mobile MVP): a DynamoDB Streams consumer that turns in-app notifications into SNS mobile push
// alerts, and derives the alerts no command writes directly. Per change:
//   - Notification INSERT: push to every live device of the user, unless the user muted the type (NOTIFPREFS).
//     The SNS platform endpoint is created lazily on the first push and kept on the Device item.
//   - Device REMOVE, or MODIFY that dropped the endpoint (new token): delete the old SNS endpoint.
//   - MatchState: `schedule_change` when a match is delayed; `match_next_up` for the match that is now first in the
//     tournament's waiting queue.
//   - Category: `check_in_open` to the approved players when check-in opens.
// A derived alert is written as a Notification item together with a once-only marker in one transaction, so a
// redelivered batch never alerts twice; the Notification INSERT then comes back through this consumer and is pushed.
// A change that fails is logged and returned in `failed` without holding back the rest of the batch (CP-128).
import {
  buildNotificationItem,
  fromMatchStateItem,
  gsiKeys,
  isQueued,
  keys,
  listDevices,
  loadPreferences,
  pushAllowed,
  transaction,
  TransactionConflictError,
  usersOfRegistrations,
  type AppDeps,
  type AppLogger,
  type DeviceRecord,
  type MatchStateRecord,
  type NotificationRecord,
} from '@courtmastr/services-api';
import type { TableChange } from '@courtmastr/services-projector';

/** Item types the push consumer reacts to (the Lambda event filter uses the same list). */
export const PUSH_TYPES: ReadonlySet<string> = new Set(['Category', 'Device', 'MatchState', 'Notification']);
/** Derived-alert markers expire after a week (table TTL). */
const MARKER_TTL_SECONDS = 7 * 86_400;
const PUSH_CONCURRENCY = 20;

export type PushPlatform = DeviceRecord['platform'];

export interface PushMessage {
  readonly title: string;
  readonly body: string;
  /** String values only (FCM data payload rule). */
  readonly data: Readonly<Record<string, string>>;
}

/** The SNS mobile push surface (SnsPushSender in AWS, RecordingPushSender locally and in tests). */
export interface PushSender {
  /** The endpoint ARN, or null when no platform application is configured for this platform (push off). */
  createEndpoint(input: { platform: PushPlatform; apnsSandbox: boolean; token: string; userData: string }): Promise<string | null>;
  /** 'gone' when the endpoint is disabled or deleted (the app was uninstalled or the token expired). */
  publish(endpointArn: string, platform: PushPlatform, apnsSandbox: boolean, message: PushMessage): Promise<'sent' | 'gone'>;
  deleteEndpoint(endpointArn: string): Promise<void>;
}

/** Records every call; endpoints are `local:<n>`. Tokens starting with `gone` answer 'gone'. */
export class RecordingPushSender implements PushSender {
  readonly sent: { endpointArn: string; platform: PushPlatform; message: PushMessage }[] = [];
  readonly deleted: string[] = [];
  readonly created: { platform: PushPlatform; token: string }[] = [];
  private readonly tokens = new Map<string, string>();

  async createEndpoint(input: { platform: PushPlatform; apnsSandbox: boolean; token: string; userData: string }): Promise<string> {
    this.created.push({ platform: input.platform, token: input.token });
    const arn = `local:${this.created.length}`;
    this.tokens.set(arn, input.token);
    return arn;
  }

  async publish(endpointArn: string, platform: PushPlatform, _apnsSandbox: boolean, message: PushMessage): Promise<'sent' | 'gone'> {
    if (this.tokens.get(endpointArn)?.startsWith('gone')) return 'gone';
    this.sent.push({ endpointArn, platform, message });
    return 'sent';
  }

  async deleteEndpoint(endpointArn: string): Promise<void> {
    this.deleted.push(endpointArn);
  }
}

export interface PushConsumerDeps {
  readonly deps: AppDeps;
  readonly sender: PushSender;
  readonly logger: AppLogger;
}

const typeOf = (change: TableChange): string => String((change.newImage ?? change.oldImage)?.type ?? '');

const mapWithConcurrency = async <T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> => {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++] as T);
  });
  await Promise.all(workers);
};

interface DerivedAlert {
  readonly tournamentId: string;
  readonly kind: string;
  readonly subject: string;
  readonly type: NotificationRecord['notificationType'];
  readonly title: string;
  readonly message: string;
  readonly data: Record<string, unknown>;
  readonly userIds: readonly string[];
}

export class PushConsumer {
  constructor(private readonly ctx: PushConsumerDeps) {}

  private get deps(): AppDeps {
    return this.ctx.deps;
  }

  async handle(changes: readonly TableChange[]): Promise<{ failed: TableChange[]; pushed: number }> {
    const failed: TableChange[] = [];
    let pushed = 0;
    // The tournaments whose waiting queue changed in this batch: next-up is evaluated once per tournament.
    const queueChanged = new Map<string, TableChange>();
    for (const change of changes) {
      const type = typeOf(change);
      if (!PUSH_TYPES.has(type)) continue;
      try {
        if (type === 'Notification' && change.newImage && !change.oldImage) pushed += await this.push(change.newImage as unknown as NotificationRecord);
        else if (type === 'Device') await this.deviceChanged(change);
        else if (type === 'MatchState') {
          const tournamentId = await this.matchChanged(change);
          if (tournamentId && !queueChanged.has(tournamentId)) queueChanged.set(tournamentId, change);
        } else if (type === 'Category') await this.categoryChanged(change);
      } catch (err) {
        this.ctx.logger.error('push change failed', { err, keys: change.keys, type });
        failed.push(change);
      }
    }
    for (const [tournamentId, change] of queueChanged) {
      try {
        await this.nextUp(tournamentId);
      } catch (err) {
        this.ctx.logger.error('next-up alert failed', { err, tournamentId });
        failed.push(change);
      }
    }
    if (pushed > 0) this.ctx.logger.info('push alerts sent', { pushed });
    return { failed, pushed };
  }

  // ------------------------------------------------------------------ push fan-out

  private async push(notification: NotificationRecord): Promise<number> {
    const nowMs = this.deps.clock.now().getTime();
    if (notification.expiresAt * 1000 <= nowMs) return 0;
    const prefs = await loadPreferences({ deps: this.deps }, notification.userId);
    if (!pushAllowed(prefs, notification.notificationType)) return 0;
    const devices = await listDevices({ deps: this.deps }, notification.userId, nowMs);
    const message: PushMessage = {
      title: notification.title,
      body: notification.message,
      data: {
        notificationId: notification.id,
        type: notification.notificationType,
        ...Object.fromEntries(Object.entries(notification.data ?? {}).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)])),
      },
    };
    let sent = 0;
    await mapWithConcurrency(devices, PUSH_CONCURRENCY, async (device) => {
      const endpointArn = device.endpointArn ?? (await this.ensureEndpoint(device));
      if (!endpointArn) return;
      const outcome = await this.ctx.sender.publish(endpointArn, device.platform, device.apnsSandbox, message);
      if (outcome === 'gone') {
        // The stream REMOVE of the device deletes the endpoint.
        await this.deps.table.delete({ Key: keys.device(device.userId, device.deviceId) });
        return;
      }
      sent += 1;
    });
    return sent;
  }

  /** Creates the SNS endpoint and keeps it on the device, unless the app re-registered with another token meanwhile. */
  private async ensureEndpoint(device: DeviceRecord): Promise<string | null> {
    const endpointArn = await this.ctx.sender.createEndpoint({ platform: device.platform, apnsSandbox: device.apnsSandbox, token: device.pushToken, userData: device.userId });
    if (!endpointArn) return null;
    try {
      await this.deps.table.update({
        Key: keys.device(device.userId, device.deviceId),
        UpdateExpression: 'SET endpointArn = :arn',
        ConditionExpression: 'pushToken = :token',
        ExpressionAttributeValues: { ':arn': endpointArn, ':token': device.pushToken },
      });
    } catch (err) {
      if ((err as { name?: string }).name !== 'ConditionalCheckFailedException') throw err;
      // The device was removed or got a new token: this endpoint is orphaned.
      await this.ctx.sender.deleteEndpoint(endpointArn);
      return null;
    }
    return endpointArn;
  }

  private async deviceChanged(change: TableChange): Promise<void> {
    const before = change.oldImage?.endpointArn;
    if (typeof before !== 'string') return;
    const after = change.newImage?.endpointArn;
    if (after === before) return;
    await this.ctx.sender.deleteEndpoint(before);
  }

  // ------------------------------------------------------------------ derived alerts

  /** Writes one notification per user with its once-only marker; a marker that exists means "already alerted". */
  private async alert(alert: DerivedAlert): Promise<number> {
    const now = this.deps.clock.now();
    const expiresAt = Math.floor(now.getTime() / 1000) + MARKER_TTL_SECONDS;
    let written = 0;
    await mapWithConcurrency(alert.userIds, PUSH_CONCURRENCY, async (userId) => {
      const tx = transaction(this.deps.table);
      tx.put({ ...keys.alertMarker(alert.tournamentId, alert.kind, `${alert.subject}:${userId}`), type: 'AlertMarker', expiresAt }, { condition: 'attribute_not_exists(PK)' });
      tx.put(buildNotificationItem(now, this.deps.ids.next(), userId, { type: alert.type, title: alert.title, message: alert.message, data: alert.data }));
      try {
        await tx.commit();
        written += 1;
      } catch (err) {
        if (!(err instanceof TransactionConflictError) || err.failedIndex !== 0) throw err;
      }
    });
    return written;
  }

  private async tournamentName(tournamentId: string): Promise<string | null> {
    return (await this.deps.repos.tournaments.get(tournamentId))?.name ?? null;
  }

  /** schedule_change on a delay; returns the tournament id when the waiting queue changed. */
  private async matchChanged(change: TableChange): Promise<string | null> {
    const after = change.newImage ? fromMatchStateItem(change.newImage) : null;
    const before = change.oldImage ? fromMatchStateItem(change.oldImage) : null;
    const ms = (after ?? before) as MatchStateRecord;
    if (after?.delayedAt && after.delayedAt !== before?.delayedAt) {
      const name = await this.tournamentName(after.tournamentId);
      if (name) {
        const reason = after.delayReason ? ` (${after.delayReason})` : '';
        await this.alert({
          tournamentId: after.tournamentId,
          kind: 'delay',
          subject: `${after.apiMatchId}:${after.delayedAt}`,
          type: 'schedule_change',
          title: 'Match delayed',
          message: `${name}: your match is delayed ${after.delayMinutes ?? 0} min${reason}.`,
          data: { tournamentId: after.tournamentId, matchId: after.apiMatchId },
          userIds: await usersOfRegistrations(this.deps.repos, after.tournamentId, [after.participant1Id, after.participant2Id]),
        });
      }
    }
    const wasQueued = before !== null && isQueued(before);
    const nowQueued = after !== null && isQueued(after);
    const reordered = wasQueued && nowQueued && before?.queueOrder !== after?.queueOrder;
    return wasQueued !== nowQueued || reordered ? ms.tournamentId : null;
  }

  /** match_next_up for the match now first in the waiting queue (once per match). */
  private async nextUp(tournamentId: string): Promise<void> {
    const items = await this.deps.table.query({
      IndexName: 'GSI2',
      KeyConditionExpression: 'GSI2PK = :pk',
      ExpressionAttributeValues: { ':pk': gsiKeys.queuePartition(tournamentId) },
      Limit: 5,
    });
    const first = items.items.map(fromMatchStateItem).find(isQueued);
    if (!first) return;
    const name = await this.tournamentName(tournamentId);
    if (!name) return;
    await this.alert({
      tournamentId,
      kind: 'nextup',
      subject: first.apiMatchId,
      type: 'match_next_up',
      title: "You're next up",
      message: `${name}: your match gets the next free court. Stay near the courts.`,
      data: { tournamentId, matchId: first.apiMatchId },
      userIds: await usersOfRegistrations(this.deps.repos, tournamentId, [first.participant1Id, first.participant2Id]),
    });
  }

  /** check_in_open to the approved entries of the category when its check-in opens. */
  private async categoryChanged(change: TableChange): Promise<void> {
    const after = change.newImage;
    if (!after || after.checkInOpen !== true || change.oldImage?.checkInOpen === true) return;
    const tournamentId = String(after.tournamentId);
    const categoryId = String(after.id);
    const name = await this.tournamentName(tournamentId);
    if (!name) return;
    const registrations = (await this.deps.repos.registrations.list(tournamentId)).filter((r) => r.categoryId === categoryId && r.status === 'approved');
    await this.alert({
      tournamentId,
      kind: 'checkin',
      subject: `${categoryId}:${String(after.updatedAt ?? after.ver ?? '0')}`,
      type: 'check_in_open',
      title: 'Check-in is open',
      message: `${name}: check in for ${String(after.name ?? 'your event')} at the desk or scan the venue QR code in the app.`,
      data: { tournamentId, categoryId },
      userIds: await usersOfRegistrations(
        this.deps.repos,
        tournamentId,
        registrations.map((r) => r.id),
      ),
    });
  }
}
