// Connection and subscription items (DDB section 7):
//   WSCONN#<connectionId> / META        principal, kind, topics, connectedAt, expiresAt (TTL = connect + 2h10m)
//   TOPIC#<channel>       / CONN#<id>   kind, expiresAt (the connection's)
//   WSTICKET#<ticketId>   / META        open connections of one public live ticket (at most 2, a display's 4), expiresAt
// Subscriber queries filter on expiresAt because TTL deletes can lag by up to ~48 h (AP27).
import { isConditionalCheckFailed, keys, transaction, type Principal, type Table } from '@courtmastr/services-api';

/** API Gateway closes a connection after 2 h; the item outlives it a little so a late $disconnect still finds it. */
export const CONNECTION_TTL_SECONDS = 2 * 3600 + 10 * 60;
/** Open viewer (non-display) connections per tournament (spec x-websocket maxPublicFanoutPerEvent); displays are exempt. */
export const MAX_PUBLIC_CONNECTIONS_PER_TOURNAMENT = 1500;
/** The counter item of a tournament's viewer connections, kept with the ticket counters. */
export const viewerCounterId = (tournamentId: string): string => `tp_${tournamentId}`;
/** spec x-websocket limits.maxSubscriptionsPerConnection */
export const MAX_SUBSCRIPTIONS = 10;

export type ConnectionKind = 'staff' | 'volunteer' | 'public';

/** What $connect stored about the caller; subscribe authorizes against it without re-reading the token. */
export type StoredPrincipal =
  | Extract<Principal, { kind: 'user' }>
  | Extract<Principal, { kind: 'volunteer' }>
  | { readonly kind: 'ticket'; readonly tournamentId: string; readonly ticketId: string; readonly displayId?: string };

export interface ConnectionRecord {
  readonly connectionId: string;
  readonly kind: ConnectionKind;
  readonly principal: StoredPrincipal;
  readonly topics: string[];
  readonly connectedAt: string;
  /** Epoch seconds (TTL attribute). */
  readonly expiresAt: number;
  /** Epoch ms after which the credential is no longer valid (close 4401 / TOKEN_EXPIRED). */
  readonly credentialExpiresAtMs: number | null;
}

export interface Subscriber {
  readonly connectionId: string;
  readonly kind: ConnectionKind;
  /** Copied from the connection at subscribe time: the broadcaster closes (4401) instead of delivering after it. */
  readonly credentialExpiresAtMs: number | null;
  /** A public connection of a venue display: it gets live events while the display is active, whatever the entitlement. */
  readonly displayId?: string;
}

export class TooManySubscriptions extends Error {
  constructor() {
    super('TOO_MANY_SUBSCRIPTIONS');
    this.name = 'TooManySubscriptions';
  }
}

export class TicketExhausted extends Error {
  constructor() {
    super('The live ticket already has the maximum number of open connections.');
    this.name = 'TicketExhausted';
  }
}

export class ConnectionStore {
  constructor(readonly table: Table) {}

  async put(record: ConnectionRecord): Promise<void> {
    await this.table.put({ Item: { ...keys.wsConnection(record.connectionId), type: 'WsConnection', ...record } });
  }

  async get(connectionId: string): Promise<ConnectionRecord | null> {
    const item = await this.table.get(keys.wsConnection(connectionId), { consistent: true });
    if (!item) return null;
    const { PK: _pk, SK: _sk, type: _t, ...rest } = item;
    return rest as unknown as ConnectionRecord;
  }

  /**
   * Claims one of the ticket's `max` connection slots (conditional ADD, capped). Every claim pushes the TTL out, since
   * `expiresAt` derives from now and so is always the later value: an all-day display keeps its cap.
   */
  async claimTicket(ticketId: string, expiresAt: number, max: number): Promise<void> {
    try {
      await this.table.update({
        Key: keys.wsTicket(ticketId),
        UpdateExpression: 'SET #type = :type, expiresAt = :exp ADD connections :one',
        ConditionExpression: 'attribute_not_exists(connections) OR connections < :max',
        ExpressionAttributeNames: { '#type': 'type' },
        ExpressionAttributeValues: { ':type': 'WsTicket', ':exp': expiresAt, ':one': 1, ':max': max },
      });
    } catch (err) {
      if (isConditionalCheckFailed(err)) throw new TicketExhausted();
      throw err;
    }
  }

  /** One replay per `windowMs` on a connection, whatever the channel: false while the last one is too recent. */
  async claimReplay(connectionId: string, nowMs: number, windowMs: number): Promise<boolean> {
    try {
      await this.table.update({
        Key: keys.wsConnection(connectionId),
        UpdateExpression: 'SET #r = :now',
        ConditionExpression: 'attribute_exists(PK) AND (attribute_not_exists(#r) OR #r < :cutoff)',
        ExpressionAttributeNames: { '#r': 'replayAt' },
        ExpressionAttributeValues: { ':now': nowMs, ':cutoff': nowMs - windowMs },
      });
      return true;
    } catch (err) {
      if (isConditionalCheckFailed(err)) return false;
      throw err;
    }
  }

  async releaseTicket(ticketId: string): Promise<void> {
    try {
      await this.table.update({
        Key: keys.wsTicket(ticketId),
        UpdateExpression: 'ADD connections :minus',
        ConditionExpression: 'connections > :zero',
        ExpressionAttributeValues: { ':minus': -1, ':zero': 0 },
      });
    } catch (err) {
      if (!isConditionalCheckFailed(err)) throw err;
    }
  }

  /** Adds `channel` to the connection (one transaction: TOPIC item + WSCONN.topics, capped at MAX_SUBSCRIPTIONS). */
  async subscribe(connection: ConnectionRecord, channel: string): Promise<void> {
    if (connection.topics.includes(channel)) return;
    await transaction(this.table)
      .put({
        ...keys.wsTopic(channel, connection.connectionId),
        type: 'WsSubscription',
        connectionId: connection.connectionId,
        kind: connection.kind,
        expiresAt: connection.expiresAt,
        credentialExpiresAtMs: connection.credentialExpiresAtMs,
        ...(connection.principal.kind === 'ticket' && connection.principal.displayId ? { displayId: connection.principal.displayId } : {}),
      })
      .update(
        keys.wsConnection(connection.connectionId),
        'SET topics = list_append(topics, :topic)',
        { condition: 'attribute_exists(PK) AND size(topics) < :max AND NOT contains(topics, :channel)', values: { ':topic': [channel], ':max': MAX_SUBSCRIPTIONS, ':channel': channel } },
        () => new TooManySubscriptions(),
      )
      .commit();
  }

  async unsubscribe(connection: ConnectionRecord, channel: string): Promise<void> {
    const remaining = connection.topics.filter((t) => t !== channel);
    if (remaining.length === connection.topics.length) return;
    await transaction(this.table)
      .delete(keys.wsTopic(channel, connection.connectionId))
      .update(keys.wsConnection(connection.connectionId), 'SET topics = :topics', { condition: 'attribute_exists(PK)', values: { ':topics': remaining } })
      .commit();
  }

  /**
   * $disconnect and GoneException cleanup: the WSCONN item, each TOPIC item it lists, and its ticket slot. `seenOn`
   * names channels the caller found the connection on: their TOPIC items go too, even when WSCONN is already gone
   * or no longer lists them (a subscribe that raced a $disconnect), so an orphan is not posted to until TTL (CP-127).
   */
  async remove(connectionId: string, seenOn: readonly string[] = []): Promise<void> {
    const connection = await this.get(connectionId);
    const channels = new Set([...(connection?.topics ?? []), ...seenOn]);
    for (const channel of channels) await this.table.delete({ Key: keys.wsTopic(channel, connectionId) });
    if (!connection) return;
    // Two removers racing ($disconnect and a GoneException) both read the record; only the one that deletes it frees
    // the slots, or each would release them and the counters would drift below the live count.
    try {
      await this.table.delete({ Key: keys.wsConnection(connectionId), ConditionExpression: 'attribute_exists(PK)' });
    } catch (err) {
      if (isConditionalCheckFailed(err)) return;
      throw err;
    }
    if (connection.principal.kind === 'ticket') {
      const counters = [connection.principal.ticketId, ...(connection.principal.displayId ? [] : [viewerCounterId(connection.principal.tournamentId)])];
      // Each release on its own: a throttled one must not skip the other (the record is gone, so no retry frees it).
      const failed = (await Promise.allSettled(counters.map((c) => this.releaseTicket(c)))).find((r): r is PromiseRejectedResult => r.status === 'rejected');
      if (failed) throw failed.reason;
    }
  }

  /** Live subscribers of a channel (AP27). */
  async subscribers(channel: string, nowSeconds: number): Promise<Subscriber[]> {
    const items = await this.table.queryAll({
      KeyConditionExpression: 'PK = :pk',
      FilterExpression: 'expiresAt > :now',
      ExpressionAttributeValues: { ':pk': keys.wsTopicPartition(channel), ':now': nowSeconds },
    });
    return items.map((i) => ({
      connectionId: String(i.connectionId),
      kind: i.kind as ConnectionKind,
      credentialExpiresAtMs: typeof i.credentialExpiresAtMs === 'number' ? i.credentialExpiresAtMs : null,
      ...(typeof i.displayId === 'string' ? { displayId: i.displayId } : {}),
    }));
  }
}
