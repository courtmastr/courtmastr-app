// The WebSocket routes, independent of the transport (API Gateway in AWS, the dev runner's server locally):
// $connect authenticates and stores the connection, $disconnect removes it, and client messages (subscribe,
// unsubscribe, ping) are validated against the spec schemas before anything else happens. A subscribe with `since`
// replays the matches changed after it straight from the table (spec 01), so catch-up never waits on the CDN copy.
import { componentValidators } from '@courtmastr/api-schema/readmodel-validators';
import { LiveAccessCache, MAX_CONNECTIONS_PER_DISPLAY, MAX_CONNECTIONS_PER_TICKET, publicLiveAllowed, type AppDeps } from '@courtmastr/services-api';
import { indexSource, loadTournamentSource, withoutLeagueSessions } from '@courtmastr/services-projector';
import { authenticateConnection, authorizeChannel, ConnectionRejected, parseChannel, type Channel } from './auth';
import { CONNECTION_TTL_SECONDS, ConnectionStore, MAX_PUBLIC_CONNECTIONS_PER_TOURNAMENT, TicketExhausted, TooManySubscriptions, viewerCounterId, type ConnectionRecord } from './connections';
import { envelope, errorEnvelope, type Envelope } from './envelope';
import { publicMatchUpdated, staffMatchUpdated } from './events';
import { GoneConnection, type PostToConnection } from './post';

export interface GatewayOptions {
  readonly deps: AppDeps;
  readonly store: ConnectionStore;
  readonly poster: PostToConnection;
  readonly publicWsEnabled: boolean;
  /** Viewer connections per tournament; tests lower it. */
  readonly maxPublicConnectionsPerTournament?: number;
  /** Base URL of the HTTP API (`.../v1`), for the subscribe ack's snapshotUrl. */
  readonly apiBaseUrl: string;
  /** Base URL of the public read models (`.../v1/public`). */
  readonly publicBaseUrl: string;
  /** Live access per tournament (60 s), shared by warm invocations so a subscribe loop costs no table reads. */
  readonly accessCache?: LiveAccessCache;
}

interface ClientMessage {
  readonly action: 'subscribe' | 'unsubscribe' | 'ping';
  readonly channel?: string;
  readonly requestId?: string;
  readonly since?: string;
}

/** Replay window and size (spec WsSubscribe.since): older or larger answers `resync`. */
export const REPLAY_WINDOW_MS = 15 * 60_000;
export const REPLAY_MAX_EVENTS = 200;
/** A connection replays one channel at most once per this window; a re-subscribe to a held channel never replays. */
export const REPLAY_MIN_INTERVAL_MS = 30_000;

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
  private readonly access: LiveAccessCache;

  constructor(private readonly options: GatewayOptions) {
    this.access = options.accessCache ?? new LiveAccessCache(options.deps);
  }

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
        await this.options.store.claimTicket(auth.principal.ticketId, expiresAt, auth.principal.displayId ? MAX_CONNECTIONS_PER_DISPLAY : MAX_CONNECTIONS_PER_TICKET);
      } catch (err) {
        if (err instanceof TicketExhausted) throw new ConnectionRejected(4429, err.message);
        throw err;
      }
      if (!auth.principal.displayId) {
        try {
          await this.options.store.claimTicket(viewerCounterId(auth.principal.tournamentId), expiresAt, this.options.maxPublicConnectionsPerTournament ?? MAX_PUBLIC_CONNECTIONS_PER_TOURNAMENT);
        } catch (err) {
          await this.options.store.releaseTicket(auth.principal.ticketId);
          if (err instanceof TicketExhausted) throw new ConnectionRejected(4429, 'This tournament has the most live viewers it allows; poll the public live read model.');
          throw err;
        }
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
    try {
      await this.options.store.put(record);
    } catch (err) {
      // No record means remove() never runs for this connection: give back the slots claimed above.
      if (auth.principal.kind === 'ticket') {
        await this.options.store.releaseTicket(auth.principal.ticketId);
        if (!auth.principal.displayId) await this.options.store.releaseTicket(viewerCounterId(auth.principal.tournamentId));
      }
      throw err;
    }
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
    const principal = connection.principal;
    const allowed =
      (await authorizeChannel(this.options.deps, principal, channel)) &&
      // Public tickets also need live scores on the tournament, or an active display: a downgrade bites on the next subscribe.
      (principal.kind !== 'ticket' || publicLiveAllowed(await this.access.get(channel.tournamentId, now.getTime()), principal.displayId));
    if (!allowed) {
      return this.send(connectionId, errorEnvelope('FORBIDDEN_CHANNEL', 'This connection may not subscribe to the channel.', now, { channel: channel.name, requestId }));
    }
    const alreadySubscribed = connection.topics.includes(channel.name);
    try {
      await this.options.store.subscribe(connection, channel.name);
    } catch (err) {
      if (err instanceof TooManySubscriptions) {
        return this.send(connectionId, errorEnvelope('TOO_MANY_SUBSCRIPTIONS', 'A connection holds at most 10 subscriptions.', now, { channel: channel.name, requestId }));
      }
      throw err;
    }
    await this.send(connectionId, envelope('subscribed', now, { channel: channel.name, requestId, data: { channel: channel.name, snapshotUrl: await this.snapshotUrl(connection, channel) } }));
    if (msg.since !== undefined && !alreadySubscribed && (await this.options.store.claimReplay(connectionId, now.getTime(), REPLAY_MIN_INTERVAL_MS))) {
      await this.replay(connectionId, connection, channel, msg.since, now);
    }
  }

  /** `matchUpdated` for every match of the channel changed after `since`, oldest first; `resync` when too old or too many. */
  private async replay(connectionId: string, connection: ConnectionRecord, channel: Channel, since: string, now: Date): Promise<void> {
    const sinceMs = Date.parse(since);
    if (Number.isNaN(sinceMs)) return;
    const resync = (hint: string): Promise<void> => this.send(connectionId, envelope('resync', now, { channel: channel.name, data: { tournamentId: channel.tournamentId, hint } }));
    if (now.getTime() - sinceMs > REPLAY_WINDOW_MS) return resync('since too old');
    const loaded = await loadTournamentSource(this.options.deps.table, channel.tournamentId);
    if (!loaded) return;
    // A public ticket never replays league session fixtures (spec 05).
    const source = connection.principal.kind === 'ticket' ? withoutLeagueSessions(loaded) : loaded;
    const changed = source.matches
      .filter((ms) => Date.parse(ms.updatedAt) > sinceMs && (!channel.matchId || ms.apiMatchId === channel.matchId))
      .sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt));
    if (changed.length === 0) return;
    if (changed.length > REPLAY_MAX_EVENTS) return resync('too many changes');
    const index = connection.principal.kind === 'ticket' ? indexSource(source) : null;
    for (const ms of changed) {
      const data = index ? publicMatchUpdated(index, channel.tournamentId, ms, 'other') : staffMatchUpdated(channel.tournamentId, ms, 'other');
      await this.send(connectionId, envelope('matchUpdated', now, { channel: channel.name, data }));
    }
  }
}
