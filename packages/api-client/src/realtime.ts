// RealtimeClient (ADR-001 4.5): one WebSocket per client to the API's /ws endpoint. Writes never go over the socket;
// it only pushes state. Channels are `tournament/{tournamentId}` and `match/{tournamentId}/{matchId}`.
//
// - Connects lazily on the first subscription and closes when the last one leaves.
// - Reconnects with exponential backoff and jitter, with a fresh token each time (close 4401 = token expired).
// - After a reconnect every subscription gets `onResync`, so its owner refetches over REST (`?updatedSince=`) before
//   trusting the stream again; nothing depends on exactly-once delivery.
// - Drops match events whose `version` is not newer than one already delivered, and coalesces bursts: a handler
//   gets one batch per flush window holding only the latest event per match, court or standings scope.
import type { Schema } from '@courtmastr/api-types';
import type { TokenProvider } from './index';

export type RealtimeMatch = Schema<'Match'>;
export type RealtimeCourt = Schema<'Court'>;

export interface MatchUpdated {
  readonly type: 'matchUpdated';
  readonly channel: string;
  readonly tournamentId: string;
  readonly matchId: string;
  readonly version: number;
  readonly match: RealtimeMatch;
  readonly reason?: string;
  /** When the server sent it (the envelope's `sentAt`): a reconnect replays from shortly before the last one. */
  readonly sentAt?: string;
}

export interface CourtUpdated {
  readonly type: 'courtUpdated';
  readonly channel: string;
  readonly tournamentId: string;
  readonly courtId: string;
  readonly court: RealtimeCourt;
  /** The public match on the court and the one called to it (spec 02); undefined from an older server. */
  readonly currentMatch?: unknown;
  readonly onDeckMatch?: unknown;
  readonly calledAt?: string | null;
}

export interface StandingsUpdated {
  readonly type: 'standingsUpdated';
  readonly channel: string;
  readonly tournamentId: string;
  readonly categoryId: string;
  readonly levelId: string | null;
  readonly standings: unknown;
}

/** A venue day's plan changed (staff only): refetch that day's ledger when `version` is newer than the one held. */
export interface ScheduleUpdated {
  readonly type: 'scheduleUpdated';
  readonly channel: string;
  readonly tournamentId: string;
  readonly venueId: string;
  readonly day: string;
  readonly version: number;
}

export type RealtimeEvent = MatchUpdated | CourtUpdated | StandingsUpdated | ScheduleUpdated;

export type RealtimeStatus = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed';

/** The part of the browser WebSocket this client uses, so tests can pass a fake. */
export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number; reason?: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export interface RealtimeSubscription {
  /** A batch of coalesced events for this channel, oldest first. */
  readonly onEvents: (events: readonly RealtimeEvent[]) => void;
  /** The stream may have missed events (reconnect, server `resync`): refetch over REST, then keep listening. */
  readonly onResync?: () => void;
  /** The server refused the channel (FORBIDDEN_CHANNEL, TOO_MANY_SUBSCRIPTIONS). */
  readonly onError?: (code: string, detail?: string) => void;
  /** Sent as `since` on every (re)subscribe: the server replays the match changes after it (spec WsSubscribe.since). */
  readonly since?: () => string | undefined;
}

export interface RealtimeClientOptions {
  /** The WebSocket endpoint, e.g. `wss://ws.courtmastr.app/v1` or `ws://localhost:3000/ws`. */
  readonly url: string | (() => string);
  /** A Cognito JWT or volunteer session token; read on every (re)connect. Nothing means do not connect. */
  readonly getToken: TokenProvider;
  readonly createSocket?: WebSocketFactory;
  /** Flush window for coalescing, in ms. 0 delivers on the next macrotask. Default 50. */
  readonly coalesceMs?: number;
  readonly initialBackoffMs?: number;
  readonly maxBackoffMs?: number;
  /** Keep-alive ping interval (the gateway idles connections out after 600 s). Default 240 s. */
  readonly pingIntervalMs?: number;
  readonly random?: () => number;
  readonly setTimer?: (fn: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
  readonly onStatus?: (status: RealtimeStatus) => void;
  readonly logger?: { warn: (message: string, details?: unknown) => void };
}

const OPEN = 1;
const CHANNEL = /^(tournament\/[A-Za-z0-9_-]{1,64}|match\/[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9_-]{1,64})$/;

export const tournamentChannel = (tournamentId: string): string => `tournament/${tournamentId}`;
export const matchChannel = (tournamentId: string, matchId: string): string => `match/${tournamentId}/${matchId}`;

interface ChannelState {
  readonly handlers: Set<RealtimeSubscription>;
  subscribed: boolean;
  pending: Map<string, RealtimeEvent>;
}

const keyOf = (event: RealtimeEvent): string => {
  switch (event.type) {
    case 'matchUpdated': return `m:${event.matchId}`;
    case 'courtUpdated': return `c:${event.courtId}`;
    case 'scheduleUpdated': return `d:${event.venueId}:${event.day}`;
    default: return `s:${event.categoryId}:${event.levelId ?? ''}`;
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Parses a server envelope into a typed event; unknown or malformed messages give null. */
export const parseEnvelope = (raw: unknown): { type: string; channel?: string; sentAt?: string; data?: unknown } | null => {
  if (typeof raw !== 'string') return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value) || typeof value.type !== 'string') return null;
    return { type: value.type, channel: typeof value.channel === 'string' ? value.channel : undefined, sentAt: typeof value.sentAt === 'string' ? value.sentAt : undefined, data: value.data };
  } catch {
    return null;
  }
};

const toEvent = (type: string, channel: string, data: unknown, sentAt?: string): RealtimeEvent | null => {
  if (!isRecord(data) || typeof data.tournamentId !== 'string') return null;
  if (type === 'matchUpdated' && typeof data.matchId === 'string' && typeof data.version === 'number' && isRecord(data.match)) {
    return { type, channel, tournamentId: data.tournamentId, matchId: data.matchId, version: data.version, match: data.match as unknown as RealtimeMatch, reason: typeof data.reason === 'string' ? data.reason : undefined, sentAt };
  }
  if (type === 'courtUpdated' && typeof data.courtId === 'string' && isRecord(data.court)) {
    return {
      type,
      channel,
      tournamentId: data.tournamentId,
      courtId: data.courtId,
      court: data.court as unknown as RealtimeCourt,
      ...('currentMatch' in data ? { currentMatch: data.currentMatch } : {}),
      ...('onDeckMatch' in data ? { onDeckMatch: data.onDeckMatch } : {}),
      ...('calledAt' in data ? { calledAt: typeof data.calledAt === 'string' ? data.calledAt : null } : {}),
    };
  }
  if (type === 'scheduleUpdated' && typeof data.venueId === 'string' && typeof data.day === 'string' && typeof data.version === 'number') {
    return { type, channel, tournamentId: data.tournamentId, venueId: data.venueId, day: data.day, version: data.version };
  }
  if (type === 'standingsUpdated' && typeof data.categoryId === 'string') {
    return { type, channel, tournamentId: data.tournamentId, categoryId: data.categoryId, levelId: typeof data.levelId === 'string' ? data.levelId : null, standings: data.standings };
  }
  return null;
};

export class RealtimeClient {
  private socket: WebSocketLike | null = null;
  private readonly channels = new Map<string, ChannelState>();
  private readonly versions = new Map<string, number>();
  private readonly floors = new Map<string, number>();
  private status: RealtimeStatus = 'idle';
  private attempt = 0;
  private everOpened = false;
  private reconnectTimer: unknown = null;
  private flushTimer: unknown = null;
  private pingTimer: unknown = null;
  private connectSeq = 0;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  constructor(private readonly options: RealtimeClientOptions) {
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  }

  get currentStatus(): RealtimeStatus {
    return this.status;
  }

  /** The channels with at least one handler. */
  get activeChannels(): string[] {
    return [...this.channels.keys()];
  }

  /** Subscribes a handler to a channel; returns the unsubscribe. */
  subscribe(channel: string, subscription: RealtimeSubscription): () => void {
    if (!CHANNEL.test(channel)) throw new Error(`Invalid realtime channel: ${channel}`);
    let state = this.channels.get(channel);
    if (!state) {
      state = { handlers: new Set(), subscribed: false, pending: new Map() };
      this.channels.set(channel, state);
    }
    state.handlers.add(subscription);
    if (this.socket && this.socket.readyState === OPEN && !state.subscribed) this.sendSubscribe(channel, state);
    else if (!this.socket && this.reconnectTimer === null) void this.connect();
    return () => this.unsubscribe(channel, subscription);
  }

  /** Forget the highest version seen for a match (after a REST refetch that may be older than a dropped event). */
  resetVersion(matchId: string): void {
    this.floors.delete(matchId);
    for (const key of [...this.versions.keys()]) if (key.endsWith(`|${matchId}`)) this.versions.delete(key);
  }

  /** Record a version the caller already holds (from a REST read), so older pushes are dropped. */
  noteVersion(matchId: string, version: number): void {
    const held = this.floors.get(matchId) ?? 0;
    if (version > held) this.floors.set(matchId, version);
  }

  /** Reconnect now if the socket is down (call on `online` and when the app comes to the foreground). */
  wake(): void {
    if (this.channels.size === 0 || (this.socket && this.status !== 'closed')) return;
    if (this.reconnectTimer !== null) {
      this.clearTimer(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.attempt = 0;
    void this.connect();
  }

  /** Closes the socket and drops every subscription. */
  close(): void {
    this.channels.clear();
    this.teardown();
    this.setStatus('idle');
  }

  private unsubscribe(channel: string, subscription: RealtimeSubscription): void {
    const state = this.channels.get(channel);
    if (!state) return;
    state.handlers.delete(subscription);
    if (state.handlers.size > 0) return;
    this.channels.delete(channel);
    if (this.socket && this.socket.readyState === OPEN && state.subscribed) this.socket.send(JSON.stringify({ action: 'unsubscribe', channel }));
    if (this.channels.size === 0) {
      this.teardown();
      this.setStatus('idle');
    }
  }

  private async connect(): Promise<void> {
    const seq = ++this.connectSeq;
    this.setStatus(this.everOpened ? 'reconnecting' : 'connecting');
    let token: string | null | undefined;
    try {
      token = await this.options.getToken();
    } catch (err) {
      this.options.logger?.warn('realtime token lookup failed', err);
      token = null;
    }
    if (seq !== this.connectSeq || this.channels.size === 0) return;
    if (!token) {
      this.scheduleReconnect();
      return;
    }
    const base = typeof this.options.url === 'function' ? this.options.url() : this.options.url;
    const url = `${base}${base.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`;
    const create = this.options.createSocket ?? ((target: string) => new WebSocket(target) as unknown as WebSocketLike);
    let socket: WebSocketLike;
    try {
      socket = create(url);
    } catch (err) {
      this.options.logger?.warn('realtime socket could not be created', err);
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    socket.onopen = () => {
      if (this.socket !== socket) return;
      const reconnected = this.everOpened;
      this.everOpened = true;
      this.attempt = 0;
      this.setStatus('open');
      for (const [channel, state] of this.channels) {
        state.subscribed = false;
        this.sendSubscribe(channel, state);
      }
      this.startPing();
      if (reconnected) this.resyncAll();
    };
    socket.onmessage = (event) => {
      if (this.socket === socket) this.handleMessage(event.data);
    };
    socket.onerror = () => {
      // The close event follows and drives the reconnect.
    };
    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.stopPing();
      for (const state of this.channels.values()) state.subscribed = false;
      if (this.channels.size === 0) {
        this.setStatus('idle');
        return;
      }
      if (event.code === 4403) {
        this.notifyError('FORBIDDEN', 'The realtime connection was refused.');
        this.setStatus('closed');
        return;
      }
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null || this.channels.size === 0) return;
    this.setStatus(this.everOpened ? 'reconnecting' : 'connecting');
    const initial = this.options.initialBackoffMs ?? 500;
    const max = this.options.maxBackoffMs ?? 30_000;
    const exp = Math.min(max, initial * 2 ** this.attempt);
    const random = this.options.random ?? Math.random;
    const delay = Math.round(exp / 2 + random() * (exp / 2));
    this.attempt += 1;
    this.reconnectTimer = this.setTimer(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
  }

  private sendSubscribe(channel: string, state: ChannelState): void {
    if (!this.socket) return;
    state.subscribed = true;
    const since = [...state.handlers].map((h) => h.since?.()).find((v): v is string => typeof v === 'string');
    this.socket.send(JSON.stringify({ action: 'subscribe', channel, ...(since ? { since } : {}) }));
  }

  private handleMessage(raw: unknown): void {
    const envelope = parseEnvelope(raw);
    if (!envelope) return;
    if (envelope.type === 'error') {
      const data = isRecord(envelope.data) ? envelope.data : {};
      const code = typeof data.code === 'string' ? data.code : 'ERROR';
      const detail = typeof data.detail === 'string' ? data.detail : undefined;
      if (code === 'TOKEN_EXPIRED') return; // the server closes with 4401 next; reconnect takes a fresh token
      if (envelope.channel) this.channels.get(envelope.channel)?.handlers.forEach((h) => h.onError?.(code, detail));
      else this.notifyError(code, detail);
      return;
    }
    if (envelope.type === 'resync') {
      const targets = envelope.channel ? [envelope.channel] : [...this.channels.keys()];
      for (const channel of targets) this.channels.get(channel)?.handlers.forEach((h) => h.onResync?.());
      return;
    }
    if (!envelope.channel) return;
    const state = this.channels.get(envelope.channel);
    if (!state) return;
    const event = toEvent(envelope.type, envelope.channel, envelope.data, envelope.sentAt);
    if (!event) return;
    if (event.type === 'matchUpdated') {
      // Each channel keeps its own high-water mark; a REST read sets a floor for every channel (noteVersion).
      const key = `${envelope.channel}|${event.matchId}`;
      const held = Math.max(this.versions.get(key) ?? 0, this.floors.get(event.matchId) ?? 0);
      if (event.version <= held) return;
      this.versions.set(key, event.version);
    }
    state.pending.set(keyOf(event), event);
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== null) return;
    this.flushTimer = this.setTimer(() => {
      this.flushTimer = null;
      this.flush();
    }, this.options.coalesceMs ?? 50);
  }

  private flush(): void {
    for (const state of this.channels.values()) {
      if (state.pending.size === 0) continue;
      const batch = [...state.pending.values()];
      state.pending = new Map();
      for (const handler of state.handlers) {
        try {
          handler.onEvents(batch);
        } catch (err) {
          this.options.logger?.warn('realtime handler failed', err);
        }
      }
    }
  }

  private resyncAll(): void {
    for (const state of this.channels.values()) {
      for (const handler of state.handlers) {
        try {
          handler.onResync?.();
        } catch (err) {
          this.options.logger?.warn('realtime resync handler failed', err);
        }
      }
    }
  }

  private notifyError(code: string, detail?: string): void {
    for (const state of this.channels.values()) state.handlers.forEach((h) => h.onError?.(code, detail));
  }

  private startPing(): void {
    this.stopPing();
    const interval = this.options.pingIntervalMs ?? 240_000;
    const tick = (): void => {
      if (this.socket && this.socket.readyState === OPEN) this.socket.send(JSON.stringify({ action: 'ping' }));
      this.pingTimer = this.setTimer(tick, interval);
    };
    this.pingTimer = this.setTimer(tick, interval);
  }

  private stopPing(): void {
    if (this.pingTimer !== null) this.clearTimer(this.pingTimer);
    this.pingTimer = null;
  }

  private teardown(): void {
    this.connectSeq += 1;
    if (this.reconnectTimer !== null) this.clearTimer(this.reconnectTimer);
    this.reconnectTimer = null;
    if (this.flushTimer !== null) this.clearTimer(this.flushTimer);
    this.flushTimer = null;
    this.stopPing();
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.onclose = null;
      socket.onmessage = null;
      try {
        socket.close(1000, 'client closed');
      } catch {
        // already closed
      }
    }
  }

  private setStatus(status: RealtimeStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.options.onStatus?.(status);
  }
}
