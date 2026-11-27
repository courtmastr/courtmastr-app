// ScoreOutbox (ADR-001 4.6): every scoring tap is written to durable storage (IndexedDB in the browser) BEFORE the
// UI shows it, then sent to POST /matches/{id}/points strictly in `seq` order per match, one request in flight per
// match, with `Idempotency-Key: eventId`. It replays on app start, `online`, foreground (`visibilitychange`) and a
// timer while anything is queued.
//
// Server answers (DDB 5.3):
// - 200 (also a duplicate replay)            -> drop the event, hand the server match to the owner.
// - 409 SEQ_CONFLICT                         -> another device moved the match: drop every queued event of that
//                                               match and rebase on the server state ("score changed elsewhere").
// - 409 MATCH_FINAL                          -> the match is over: drop its queue, tell the owner why.
// - 401                                      -> keep the queue, pause that tournament's queues (credentials are per
//                                               tournament) until the owner calls resume() (re-auth/PIN). Other
//                                               tournaments keep sending (C-07).
// - 429, 5xx, network                        -> keep the event, retry with exponential backoff and jitter.
// - any other 4xx                            -> drop that event and the rest of the match queue (later seqs cannot
//                                               apply), and report the rejection.
// The outbox is keyed by tournament and match, never by token, so it survives a re-auth. Events expire after 72 h,
// the idempotency window.
import type { Schema } from '@courtmastr/api-types';

export type OutboxSide = 'participant1' | 'participant2';

export interface OutboxEvent {
  readonly eventId: string;
  readonly tournamentId: string;
  readonly matchId: string;
  readonly seq: number;
  readonly gameNumber: number;
  readonly side: OutboxSide;
  readonly delta: 1 | -1;
  readonly createdAt: number;
}

export type OutboxMatch = Schema<'Match'>;

/** What the transport made of one send. */
export type SendOutcome =
  | { readonly kind: 'applied'; readonly match: OutboxMatch }
  | { readonly kind: 'conflict'; readonly code: string; readonly message: string; readonly match?: OutboxMatch; readonly lastSeq?: number }
  | { readonly kind: 'final'; readonly message: string }
  | { readonly kind: 'unauthorized'; readonly message: string }
  | { readonly kind: 'retry'; readonly message: string }
  | { readonly kind: 'rejected'; readonly code?: string; readonly message: string };

export interface OutboxStorage {
  load(): Promise<OutboxEvent[]>;
  put(event: OutboxEvent): Promise<void>;
  remove(eventIds: readonly string[]): Promise<void>;
}

export interface ScoreOutboxListener {
  /** The server applied the event; `match` is its state after it. */
  onApplied?(event: OutboxEvent, match: OutboxMatch): void;
  /** Queued events of this match were dropped because the server state moved on; rebase the display on `match`. */
  onRebase?(matchId: string, info: { code: string; message: string; dropped: number; match?: OutboxMatch }): void;
  /** An event was refused for good (rejected or final). */
  onRejected?(event: OutboxEvent, info: { code?: string; message: string; dropped: number }): void;
  /** Sending paused for one tournament: its credential is no longer accepted. Call resume() after re-auth. */
  onAuthRequired?(message: string, tournamentId: string): void;
  /** A send failed and will be retried. */
  onRetry?(event: OutboxEvent, message: string, attempt: number): void;
  /** The queue changed (for pending badges). */
  onChange?(): void;
}

export interface ScoreOutboxOptions {
  readonly storage: OutboxStorage;
  readonly send: (event: OutboxEvent) => Promise<SendOutcome>;
  readonly listener?: ScoreOutboxListener;
  readonly newEventId?: () => string;
  readonly now?: () => number;
  readonly random?: () => number;
  readonly ttlMs?: number;
  readonly initialBackoffMs?: number;
  readonly maxBackoffMs?: number;
  /** Replay timer while the queue is not empty. Default 10 s. */
  readonly replayIntervalMs?: number;
  readonly setTimer?: (fn: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}

export interface EnqueueInput {
  readonly tournamentId: string;
  readonly matchId: string;
  /** The server's lastSeq for the match as the client knows it. */
  readonly lastSeq: number;
  readonly gameNumber: number;
  readonly side: OutboxSide;
  readonly delta: 1 | -1;
}

export const OUTBOX_TTL_MS = 72 * 60 * 60 * 1000;

const uuid = (): string => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const hex = Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

export class ScoreOutbox {
  private readonly queues = new Map<string, OutboxEvent[]>();
  private readonly inFlight = new Set<string>();
  private readonly attempts = new Map<string, number>();
  private readonly retryTimers = new Map<string, unknown>();
  private replayTimer: unknown = null;
  /** Tournaments whose credential was refused (C-07): their queues wait for resume(); the others keep sending. */
  private readonly paused = new Set<string>();
  private loaded: Promise<void> | null = null;
  private detach: (() => void) | null = null;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  constructor(private readonly options: ScoreOutboxOptions) {
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  }

  /** Loads the durable queue (dropping expired events). Safe to call more than once. */
  init(): Promise<void> {
    this.loaded ??= (async () => {
      const now = this.now();
      const ttl = this.options.ttlMs ?? OUTBOX_TTL_MS;
      const events = await this.options.storage.load();
      const expired: string[] = [];
      for (const event of events.sort((a, b) => a.seq - b.seq)) {
        if (now - event.createdAt > ttl) {
          expired.push(event.eventId);
          continue;
        }
        const queue = this.queues.get(event.matchId) ?? [];
        queue.push(event);
        this.queues.set(event.matchId, queue);
      }
      if (expired.length > 0) await this.options.storage.remove(expired);
      this.changed();
    })();
    return this.loaded;
  }

  /** Starts the replay triggers: app start, `online`, foreground and a timer while the queue is not empty. */
  start(target: { addEventListener: (type: string, fn: () => void) => void; removeEventListener: (type: string, fn: () => void) => void } | null = typeof window !== 'undefined' ? window : null): void {
    if (this.detach) return;
    const replay = (): void => {
      void this.flushAll();
    };
    const onVisibility = (): void => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') replay();
    };
    target?.addEventListener('online', replay);
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
    this.detach = () => {
      target?.removeEventListener('online', replay);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
    };
    void this.init().then(replay);
  }

  stop(): void {
    this.detach?.();
    this.detach = null;
    if (this.replayTimer !== null) this.clearTimer(this.replayTimer);
    this.replayTimer = null;
    for (const handle of this.retryTimers.values()) this.clearTimer(handle);
    this.retryTimers.clear();
  }

  /** Queued events of one match, in seq order. */
  pending(matchId: string): readonly OutboxEvent[] {
    return this.queues.get(matchId) ?? [];
  }

  pendingCount(matchId?: string): number {
    if (matchId) return this.pending(matchId).length;
    let total = 0;
    for (const queue of this.queues.values()) total += queue.length;
    return total;
  }

  /** True when that tournament's queues (or, without an id, any queue) wait for re-auth. */
  isPaused(tournamentId?: string): boolean {
    return tournamentId === undefined ? this.paused.size > 0 : this.paused.has(tournamentId);
  }

  /**
   * Writes one tap to durable storage, then starts sending. The event's seq follows the server's lastSeq and any
   * events already queued for the match.
   */
  async enqueue(input: EnqueueInput): Promise<OutboxEvent> {
    await this.init();
    const queue = this.queues.get(input.matchId) ?? [];
    const lastQueued = queue.length > 0 ? queue[queue.length - 1].seq : 0;
    const event: OutboxEvent = {
      eventId: (this.options.newEventId ?? uuid)(),
      tournamentId: input.tournamentId,
      matchId: input.matchId,
      seq: Math.max(input.lastSeq, lastQueued) + 1,
      gameNumber: input.gameNumber,
      side: input.side,
      delta: input.delta,
      createdAt: this.now(),
    };
    await this.options.storage.put(event);
    queue.push(event);
    this.queues.set(input.matchId, queue);
    this.changed();
    void this.flush(input.matchId);
    return event;
  }

  /** Lifts every auth pause and replays everything. */
  resume(): void {
    this.paused.clear();
    void this.flushAll();
  }

  /** Drops every queued event of a match (e.g. the operator reset it). */
  async discard(matchId: string): Promise<number> {
    const queue = this.queues.get(matchId) ?? [];
    if (queue.length === 0) return 0;
    this.queues.delete(matchId);
    await this.options.storage.remove(queue.map((e) => e.eventId));
    this.changed();
    return queue.length;
  }

  /** Sends every queue. */
  async flushAll(): Promise<void> {
    await this.init();
    await Promise.all([...this.queues.keys()].map((matchId) => this.flush(matchId)));
  }

  /** Sends one match's queue in seq order, one request at a time. Resolves when the queue is empty or stalled. */
  async flush(matchId: string): Promise<void> {
    await this.init();
    if (this.inFlight.has(matchId)) return;
    this.inFlight.add(matchId);
    try {
      for (;;) {
        const queue = this.queues.get(matchId);
        const event = queue?.[0];
        if (!event || this.paused.has(event.tournamentId)) return;
        let outcome: SendOutcome;
        try {
          outcome = await this.options.send(event);
        } catch (err) {
          outcome = { kind: 'retry', message: err instanceof Error ? err.message : 'Network error' };
        }
        const done = await this.settle(event, outcome);
        if (!done) return;
      }
    } finally {
      this.inFlight.delete(matchId);
      this.armReplay();
    }
  }

  /** Applies one outcome. Returns true when the next event may be sent right away. */
  private async settle(event: OutboxEvent, outcome: SendOutcome): Promise<boolean> {
    const { listener } = this.options;
    switch (outcome.kind) {
      case 'applied': {
        await this.removeEvents(event.matchId, [event.eventId]);
        this.attempts.delete(event.matchId);
        listener?.onApplied?.(event, outcome.match);
        return true;
      }
      case 'conflict': {
        const dropped = await this.dropMatch(event.matchId);
        listener?.onRebase?.(event.matchId, { code: outcome.code, message: outcome.message, dropped, match: outcome.match });
        return false;
      }
      case 'final': {
        const dropped = await this.dropMatch(event.matchId);
        listener?.onRejected?.(event, { code: 'MATCH_FINAL', message: outcome.message, dropped });
        return false;
      }
      case 'rejected': {
        const dropped = await this.dropMatch(event.matchId);
        listener?.onRejected?.(event, { code: outcome.code, message: outcome.message, dropped });
        return false;
      }
      case 'unauthorized': {
        // Reported once per pause: the parallel queues of the same tournament do not prompt again.
        if (this.paused.has(event.tournamentId)) return false;
        this.paused.add(event.tournamentId);
        listener?.onAuthRequired?.(outcome.message, event.tournamentId);
        return false;
      }
      case 'retry': {
        const attempt = (this.attempts.get(event.matchId) ?? 0) + 1;
        this.attempts.set(event.matchId, attempt);
        listener?.onRetry?.(event, outcome.message, attempt);
        this.scheduleRetry(event.matchId, attempt);
        return false;
      }
    }
  }

  private scheduleRetry(matchId: string, attempt: number): void {
    if (this.retryTimers.has(matchId)) return;
    const initial = this.options.initialBackoffMs ?? 1000;
    const max = this.options.maxBackoffMs ?? 30_000;
    const exp = Math.min(max, initial * 2 ** (attempt - 1));
    const delay = Math.round(exp / 2 + (this.options.random ?? Math.random)() * (exp / 2));
    this.retryTimers.set(
      matchId,
      this.setTimer(() => {
        this.retryTimers.delete(matchId);
        void this.flush(matchId);
      }, delay),
    );
  }

  private armReplay(): void {
    if (this.replayTimer !== null || this.pendingCount() === 0 || !this.detach) return;
    this.replayTimer = this.setTimer(() => {
      this.replayTimer = null;
      void this.flushAll().finally(() => this.armReplay());
    }, this.options.replayIntervalMs ?? 10_000);
  }

  private async dropMatch(matchId: string): Promise<number> {
    const queue = this.queues.get(matchId) ?? [];
    this.attempts.delete(matchId);
    await this.removeEvents(matchId, queue.map((e) => e.eventId));
    return queue.length;
  }

  private async removeEvents(matchId: string, eventIds: readonly string[]): Promise<void> {
    if (eventIds.length === 0) return;
    const ids = new Set(eventIds);
    const queue = (this.queues.get(matchId) ?? []).filter((e) => !ids.has(e.eventId));
    if (queue.length > 0) this.queues.set(matchId, queue);
    else this.queues.delete(matchId);
    try {
      await this.options.storage.remove(eventIds);
    } finally {
      this.changed();
    }
  }

  private changed(): void {
    this.options.listener?.onChange?.();
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }
}

/** Non-durable storage for tests and for browsers without IndexedDB (private windows). */
export class MemoryOutboxStorage implements OutboxStorage {
  private readonly events = new Map<string, OutboxEvent>();

  async load(): Promise<OutboxEvent[]> {
    return [...this.events.values()];
  }

  async put(event: OutboxEvent): Promise<void> {
    this.events.set(event.eventId, event);
  }

  async remove(eventIds: readonly string[]): Promise<void> {
    for (const id of eventIds) this.events.delete(id);
  }
}

const DB_NAME = 'courtmastr-score-outbox';
const STORE = 'events';

const promisify = <T>(request: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });

/** IndexedDB storage: one object store keyed by eventId. */
export class IndexedDbOutboxStorage implements OutboxStorage {
  private db: Promise<IDBDatabase> | null = null;

  constructor(private readonly factory: IDBFactory = indexedDB, private readonly name: string = DB_NAME) {}

  private open(): Promise<IDBDatabase> {
    this.db ??= new Promise((resolve, reject) => {
      const request = this.factory.open(this.name, 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE, { keyPath: 'eventId' });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed'));
    });
    return this.db;
  }

  async load(): Promise<OutboxEvent[]> {
    const db = await this.open();
    return promisify(db.transaction(STORE, 'readonly').objectStore(STORE).getAll() as IDBRequest<OutboxEvent[]>);
  }

  async put(event: OutboxEvent): Promise<void> {
    const db = await this.open();
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(event);
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB write failed'));
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB write aborted'));
    });
  }

  async remove(eventIds: readonly string[]): Promise<void> {
    if (eventIds.length === 0) return;
    const db = await this.open();
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    for (const id of eventIds) store.delete(id);
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB delete failed'));
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB delete aborted'));
    });
  }
}

/** IndexedDB when the browser has it, otherwise memory (the queue then lasts only for the page's lifetime). */
export const defaultOutboxStorage = (): OutboxStorage =>
  typeof indexedDB !== 'undefined' ? new IndexedDbOutboxStorage() : new MemoryOutboxStorage();

/** Applies queued taps to a server match for optimistic display. Events the server already applied are skipped. */
export const applyPendingEvents = <M extends { lastSeq?: number; scores: Array<{ gameNumber: number; score1: number; score2: number; isComplete: boolean }> }>(
  match: M,
  events: readonly OutboxEvent[],
): M => {
  const lastSeq = match.lastSeq ?? 0;
  const unapplied = events.filter((e) => e.seq > lastSeq);
  if (unapplied.length === 0) return match;
  const scores = match.scores.map((g) => ({ ...g }));
  for (const event of unapplied) {
    const game = scores.find((g) => g.gameNumber === event.gameNumber && !g.isComplete);
    if (!game) continue;
    if (event.side === 'participant1') game.score1 = Math.max(0, game.score1 + event.delta);
    else game.score2 = Math.max(0, game.score2 + event.delta);
  }
  return { ...match, scores };
};
