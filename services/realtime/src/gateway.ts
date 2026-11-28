// The WebSocket routes, independent of the transport (API Gateway in AWS, the dev runner's server locally):
// $connect authenticates and stores the connection, $disconnect removes it, and client messages (subscribe,
// unsubscribe, ping) are validated against the spec schemas before anything else happens.
import { componentValidators } from '@courtmastr/api-schema/readmodel-validators';
import type { AppDeps } from '@courtmastr/services-api';
import { authenticateConnection, authorizeChannel, ConnectionRejected, parseChannel, type Channel } from './auth';
import { CONNECTION_TTL_SECONDS, ConnectionStore, TicketExhausted, TooManySubscriptions, type ConnectionRecord } from './connections';
import { envelope, errorEnvelope, type Envelope } from './envelope';
import { GoneConnection, type PostToConnection } from './post';

export interface GatewayOptions {
  readonly deps: AppDeps;
  readonly store: ConnectionStore;
  readonly poster: PostToConnection;
  readonly publicWsEnabled: boolean;
  /** Base URL of the HTTP API (`.../v1`), for the subscribe ack's snapshotUrl. */
  readonly apiBaseUrl: string;
  /** Base URL of the public read models (`.../v1/public`). */
  readonly publicBaseUrl: string;
}

interface ClientMessage {
  readonly action: 'subscribe' | 'unsubscribe' | 'ping';
  readonly channel?: string;
  readonly requestId?: string;
}

const parse = (raw: string): ClientMessage | null => {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (componentValidators.WsSubscribe(value) || componentValidators.WsUnsubscribe(value) || componentValidators.WsPing(value)) return value as ClientMessage;
  return null;
};

export class RealtimeGateway {
  constructor(private readonly options: GatewayOptions) {}

  private now(): Date {
    return this.options.deps.clock.now();
  }

  /** A client that left before the reply is not an error: drop its record, as the broadcaster does. */
  private async send(connectionId: string, message: Envelope): Promise<void> {
    try {
      await this.options.poster.post(connectionId, JSON.stringify(message));
    } catch (err) {
      if (!(err instanceof GoneConnection)) throw err;
      await this.options.store.remove(connectionId);
    }
  }

  /** $connect. Throws ConnectionRejected (close code 4401 / 4429) when the caller may not connect. */
  async connect(connectionId: string, token: string | undefined): Promise<ConnectionRecord> {
    const now = this.now();
    const auth = await authenticateConnection(this.options.deps, token, { publicWsEnabled: this.options.publicWsEnabled, nowMs: now.getTime() });
    const expiresAt = Math.floor(now.getTime() / 1000) + CONNECTION_TTL_SECONDS;
    if (auth.principal.kind === 'ticket') {
      try {
        await this.options.store.claimTicket(auth.principal.ticketId, expiresAt);
      } catch (err) {
        if (err instanceof TicketExhausted) throw new ConnectionRejected(4429, err.message);
        throw err;
      }
    }
    const record: ConnectionRecord = {
      connectionId,
      kind: auth.kind,
      principal: auth.principal,
      topics: [],
      connectedAt: now.toISOString(),
      expiresAt,
      credentialExpiresAtMs: auth.credentialExpiresAtMs,
    };
    await this.options.store.put(record);
    return record;
  }

  async disconnect(connectionId: string): Promise<void> {
    await this.options.store.remove(connectionId);
  }

  private async snapshotUrl(connection: ConnectionRecord, channel: Channel): Promise<string> {
    if (connection.principal.kind === 'ticket') {
      const tournament = await this.options.deps.repos.tournaments.get(channel.tournamentId);
      return `${this.options.publicBaseUrl}/tournaments/${tournament?.slug ?? channel.tournamentId}/live`;
    }
    const base = `${this.options.apiBaseUrl}/tournaments/${channel.tournamentId}`;
    return channel.matchId ? `${base}/matches/${channel.matchId}` : `${base}/matches`;
  }

  /** A client message. Every reply goes back over the connection; nothing is thrown for a bad message. */
  async message(connectionId: string, raw: string): Promise<void> {
    const now = this.now();
    const connection = await this.options.store.get(connectionId);
    if (!connection) return;
    if (connection.credentialExpiresAtMs !== null && connection.credentialExpiresAtMs <= now.getTime()) {
      await this.send(connectionId, errorEnvelope('TOKEN_EXPIRED', 'The token expired; reconnect with a fresh one.', now));
      await this.options.poster.close(connectionId, 4401, 'token expired');
      await this.options.store.remove(connectionId);
      return;
    }
    const msg = parse(raw);
    if (!msg) return this.send(connectionId, errorEnvelope('INVALID_MESSAGE', 'Expected a subscribe, unsubscribe or ping message.', now));
    const requestId = msg.requestId;
    if (msg.action === 'ping') return this.send(connectionId, envelope('pong', now));
    const channel = parseChannel(msg.channel ?? '');
    if (!channel) return this.send(connectionId, errorEnvelope('INVALID_MESSAGE', 'Unknown channel.', now, { requestId }));
    if (msg.action === 'unsubscribe') {
      await this.options.store.unsubscribe(connection, channel.name);
      return this.send(connectionId, envelope('unsubscribed', now, { channel: channel.name, requestId, data: { channel: channel.name } }));
    }
    if (!(await authorizeChannel(this.options.deps, connection.principal, channel))) {
      return this.send(connectionId, errorEnvelope('FORBIDDEN_CHANNEL', 'This connection may not subscribe to the channel.', now, { channel: channel.name, requestId }));
    }
    try {
      await this.options.store.subscribe(connection, channel.name);
    } catch (err) {
      if (err instanceof TooManySubscriptions) {
        return this.send(connectionId, errorEnvelope('TOO_MANY_SUBSCRIPTIONS', 'A connection holds at most 10 subscriptions.', now, { channel: channel.name, requestId }));
      }
      throw err;
    }
    await this.send(connectionId, envelope('subscribed', now, { channel: channel.name, requestId, data: { channel: channel.name, snapshotUrl: await this.snapshotUrl(connection, channel) } }));
  }
}
