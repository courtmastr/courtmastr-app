// @vitest-environment node
// Push consumer units (mobile MVP): notification fan-out to a user's devices with lazy SNS endpoints, preference
// mutes, gone devices, endpoint cleanup on token change, and the derived alerts (delay, next up, check-in open)
// written once per user. Also the SNS sender: payload shape per platform, endpoint reuse and 'gone' mapping.
import { buildNotificationItem, gsiKeys, keys } from '@courtmastr/services-api';
import type { TableChange } from '@courtmastr/services-projector';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cmd, expectStatus, generate, workspace } from '../../api/test/support/workspace';
import { startHarness, type Harness, type TestUser } from '../../api/test/support/harness';
import { PushConsumer, RecordingPushSender, SnsPushSender, snsMessage, type SnsSender } from '../src';

let h: Harness;
let owner: TestUser;
let orgId: string;

beforeAll(async () => {
  h = await startHarness();
  owner = await h.user('push-owner');
  orgId = await h.org(owner);
});

afterAll(async () => {
  await h.close();
});

const consumer = (sender = new RecordingPushSender()) => ({ sender, push: new PushConsumer({ deps: h.runtime.deps, sender, logger: h.runtime.deps.logger }) });

const insert = (item: Record<string, unknown>): TableChange => ({ keys: { PK: item.PK, SK: item.SK }, newImage: item });

const notification = (userId: string, type = 'match_ready', data: Record<string, unknown> = { matchId: 'm1' }): TableChange =>
  insert(buildNotificationItem(h.clock.now(), `n${Math.random().toString(36).slice(2, 10)}`, userId, { type: type as never, title: 'Court 1', message: 'Your match is ready', data }));

const device = async (user: TestUser, deviceId: string, platform: 'ios' | 'android', pushToken: string): Promise<void> => {
  expectStatus(await h.call('PUT', `/v1/me/devices/${deviceId}`, { token: user.token, body: { platform, pushToken } }), 201);
};

const notificationsOf = async (userId: string): Promise<Record<string, unknown>[]> =>
  h.runtime.deps.table.queryAll({ KeyConditionExpression: 'PK = :pk AND begins_with(SK, :p)', ExpressionAttributeValues: { ':pk': `USER#${userId}`, ':p': 'NOTIF#' } });

/** Links a registration's player to a user (roster userId + USER#u/TPLAYER), as createTournamentPlayer does. */
const link = async (t: string, registrationId: string, user: TestUser): Promise<void> => {
  const reg = expectStatus(await h.call<Record<string, string>>('GET', `/v1/tournaments/${t}/registrations/${registrationId}`, { token: owner.token }), 200).body;
  const playerId = reg.playerId as string;
  await h.runtime.deps.table.update({ Key: keys.player(t, playerId), UpdateExpression: 'SET userId = :u', ExpressionAttributeValues: { ':u': user.id } });
  await h.runtime.deps.table.put({ Item: { ...keys.userTournamentPlayer(user.id, t, playerId), type: 'UserTournamentPlayer', userId: user.id, tournamentId: t, playerId, linkedAt: h.clock.now().toISOString() } });
};

const queued = async (t: string): Promise<Record<string, unknown>[]> =>
  (await h.runtime.deps.table.query({ IndexName: 'GSI2', KeyConditionExpression: 'GSI2PK = :pk', ExpressionAttributeValues: { ':pk': gsiKeys.queuePartition(t) } })).items;

describe('notification fan-out', () => {
  it('pushes to every device, creating the endpoint once and keeping it on the device', async () => {
    const user = await h.user('push-fanout');
    await device(user, 'phone', 'ios', 'apns-token-1111');
    await device(user, 'tablet', 'android', 'fcm-token-2222');
    const { sender, push } = consumer();

    expect(await push.handle([notification(user.id)])).toEqual({ failed: [], pushed: 2 });
    expect(sender.created).toHaveLength(2);
    expect(sender.sent.map((s) => s.platform).sort()).toEqual(['android', 'ios']);
    expect(sender.sent[0]?.message).toMatchObject({ title: 'Court 1', body: 'Your match is ready', data: { type: 'match_ready', matchId: 'm1' } });
    expect((await h.runtime.deps.table.get(keys.device(user.id, 'phone')))?.endpointArn).toMatch(/^local:/);

    expect((await push.handle([notification(user.id)])).pushed).toBe(2);
    expect(sender.created).toHaveLength(2);
    // Not an INSERT (a read flag update): nothing is pushed.
    const read = notification(user.id);
    expect((await push.handle([{ ...read, oldImage: read.newImage }])).pushed).toBe(0);
  });

  it('respects muted types and the push switch, and skips expired notifications', async () => {
    const user = await h.user('push-muted');
    await device(user, 'phone', 'android', 'fcm-token-3333');
    const { sender, push } = consumer();
    expectStatus(await h.call('PATCH', '/v1/me/notification-preferences', { token: user.token, body: { types: { announcement: false } } }), 200);
    expect((await push.handle([notification(user.id, 'announcement')])).pushed).toBe(0);
    expect((await push.handle([notification(user.id, 'match_ready')])).pushed).toBe(1);

    const expired = notification(user.id);
    expect((await push.handle([{ ...expired, newImage: { ...expired.newImage, expiresAt: 1 } }])).pushed).toBe(0);

    expectStatus(await h.call('PATCH', '/v1/me/notification-preferences', { token: user.token, body: { push: false } }), 200);
    expect((await push.handle([notification(user.id, 'match_ready')])).pushed).toBe(0);
    expect(sender.sent).toHaveLength(1);
  });

  it('drops a device whose endpoint is gone', async () => {
    const user = await h.user('push-gone');
    await device(user, 'old-phone', 'ios', 'gone-token-4444');
    const { push } = consumer();
    expect((await push.handle([notification(user.id)])).pushed).toBe(0);
    expect(await h.runtime.deps.table.get(keys.device(user.id, 'old-phone'))).toBeUndefined();
  });

  it('keeps no endpoint when the device got a new token while the endpoint was being created', async () => {
    const user = await h.user('push-race');
    await device(user, 'phone', 'ios', 'apns-token-5555');
    const sender = new RecordingPushSender();
    const original = sender.createEndpoint.bind(sender);
    sender.createEndpoint = async (input) => {
      const arn = await original(input);
      await h.runtime.deps.table.update({ Key: keys.device(user.id, 'phone'), UpdateExpression: 'SET pushToken = :t', ExpressionAttributeValues: { ':t': 'apns-token-6666' } });
      return arn;
    };
    const { push } = consumer(sender);
    expect((await push.handle([notification(user.id)])).pushed).toBe(0);
    expect(sender.deleted).toEqual(['local:1']);
    expect((await h.runtime.deps.table.get(keys.device(user.id, 'phone')))?.endpointArn).toBeUndefined();
  });

  it('deletes the old SNS endpoint when a device is removed or its endpoint dropped', async () => {
    const { sender, push } = consumer();
    const old = { PK: 'USER#u1', SK: 'DEVICE#d1', type: 'Device', endpointArn: 'arn:old' };
    await push.handle([{ keys: { PK: old.PK, SK: old.SK }, oldImage: old }]);
    await push.handle([{ keys: { PK: old.PK, SK: old.SK }, oldImage: old, newImage: { ...old, endpointArn: undefined } }]);
    await push.handle([{ keys: { PK: old.PK, SK: old.SK }, oldImage: old, newImage: old }]);
    expect(sender.deleted).toEqual(['arn:old', 'arn:old']);
  });
});

describe('derived alerts', () => {
  it('alerts next up, a delay and check-in open once per user, even when the batch is redelivered', async () => {
    const t = (await h.tournament(owner, orgId, { settings: { minRestTimeMinutes: 0 } })).id;
    expectStatus(await h.call('POST', `/v1/tournaments/${t}/state-transitions`, { token: owner.token, body: { to: 'REG_OPEN' }, headers: cmd() }), 200);
    const ws = await workspace(h, owner, t, 4, { seeded: true });
    const bracket = await generate(h, owner, ws);
    const items = await queued(t);
    const first = items.find((i) => i.apiMatchId === bracket.matches.find((m) => m.round === 1)?.id) ?? items[0];
    expect(first).toBeDefined();
    const p1 = await h.user('push-alert-p1');
    const p2 = await h.user('push-alert-p2');
    await link(t, String(first?.participant1Id), p1);
    await link(t, String(first?.participant2Id), p2);
    const { push } = consumer();

    // Next up: a queue change for the tournament alerts the players of the first queued match.
    const queueChange: TableChange = { keys: { PK: first?.PK, SK: first?.SK }, newImage: first };
    await push.handle([queueChange]);
    await push.handle([queueChange]);
    const nextUp = (await notificationsOf(p1.id)).filter((n) => n.notificationType === 'match_next_up');
    expect(nextUp).toHaveLength(1);
    expect(nextUp[0]).toMatchObject({ title: "You're next up", data: { tournamentId: t, matchId: first?.apiMatchId } });

    // Delay: once per delayedAt.
    const delayed = { ...first, delayedAt: h.clock.now().toISOString(), delayMinutes: 15, delayReason: 'court repair' };
    await push.handle([{ keys: queueChange.keys, oldImage: first, newImage: delayed }]);
    await push.handle([{ keys: queueChange.keys, oldImage: first, newImage: delayed }]);
    const delays = (await notificationsOf(p2.id)).filter((n) => n.notificationType === 'schedule_change');
    expect(delays).toHaveLength(1);
    expect(delays[0]?.message).toContain('15 min (court repair)');

    // Check-in open: the category's approved entries, once per opening.
    const category = (await h.runtime.deps.table.get(keys.category(t, ws.categoryId))) as Record<string, unknown>;
    const opened = { ...category, checkInOpen: true, updatedAt: '2026-11-27T10:00:00.000Z' };
    const change: TableChange = { keys: { ...keys.category(t, ws.categoryId) }, oldImage: { ...category, checkInOpen: false }, newImage: opened };
    await push.handle([change]);
    await push.handle([change]);
    // Already open before: no alert.
    await push.handle([{ ...change, oldImage: opened }]);
    for (const user of [p1, p2]) expect((await notificationsOf(user.id)).filter((n) => n.notificationType === 'check_in_open')).toHaveLength(1);
  });
});

describe('SnsPushSender', () => {
  it('builds the FCM v1 and APNs payloads', () => {
    const message = { title: 'Up next', body: 'Court 2', data: { matchId: 'm1' } };
    const android = JSON.parse(snsMessage('android', false, message)) as Record<string, string>;
    expect(JSON.parse(android.GCM as string)).toEqual({ fcmV1Message: { message: { notification: { title: 'Up next', body: 'Court 2' }, data: { matchId: 'm1' }, android: { priority: 'high' } } } });
    const sandbox = JSON.parse(snsMessage('ios', true, message)) as Record<string, string>;
    expect(Object.keys(sandbox).sort()).toEqual(['APNS_SANDBOX', 'default']);
    expect(JSON.parse(sandbox.APNS_SANDBOX as string)).toEqual({ aps: { alert: { title: 'Up next', body: 'Court 2' }, sound: 'default' }, matchId: 'm1' });
    expect(Object.keys(JSON.parse(snsMessage('ios', false, message)) as object)).toContain('APNS');
  });

  it('reuses an existing endpoint, maps gone errors, and is off without a platform application', async () => {
    const calls: string[] = [];
    let publishError: Error | null = null;
    const client: SnsSender = {
      send: async (command: object) => {
        const name = command.constructor.name;
        calls.push(name);
        if (name === 'CreatePlatformEndpointCommand') throw new Error('Invalid parameter: Token Reason: Endpoint arn:aws:sns:us-east-1:1:endpoint/APNS/app/abc already exists with the same Token, but different attributes.');
        if (name === 'PublishCommand' && publishError) throw publishError;
        return {};
      },
    };
    const sns = new SnsPushSender({ apns: 'arn:app' }, client);
    expect(await sns.createEndpoint({ platform: 'android', apnsSandbox: false, token: 't', userData: 'u' })).toBeNull();
    expect(await sns.createEndpoint({ platform: 'ios', apnsSandbox: false, token: 't', userData: 'u' })).toBe('arn:aws:sns:us-east-1:1:endpoint/APNS/app/abc');
    expect(calls).toEqual(['CreatePlatformEndpointCommand', 'SetEndpointAttributesCommand']);

    expect(await sns.publish('arn:e', 'ios', false, { title: 'a', body: 'b', data: {} })).toBe('sent');
    publishError = Object.assign(new Error('disabled'), { name: 'EndpointDisabledException' });
    expect(await sns.publish('arn:e', 'ios', false, { title: 'a', body: 'b', data: {} })).toBe('gone');
    publishError = Object.assign(new Error('throttled'), { name: 'ThrottledException' });
    await expect(sns.publish('arn:e', 'ios', false, { title: 'a', body: 'b', data: {} })).rejects.toThrow('throttled');
  });
});
