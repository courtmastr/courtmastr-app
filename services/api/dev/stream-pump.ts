// Dev-only stream pump (ADR-001 4.7): replays the in-process fake's change feed (packages/ddb-local-fake streams.ts)
// to the stream consumers (broadcaster, projector) the way Lambda's event source mapping replays a DynamoDB stream:
// in commit order, in batches gathered over a short window, one batch at a time, from a checkpoint. A consumer that
// throws is logged and the batch is not retried (the AWS mapping would bisect and retry; locally the next write
// carries the current state anyway). DynamoDB Local has no change feed here, so the pump is unavailable against it.
import type { ChangeRecord } from '@courtmastr/ddb-local-fake';
import type { AppLogger } from '../src/logging';

/** The change feed surface the pump reads (the fake's ChangeFeed). */
export interface ChangeSource {
  read(afterSequence?: string, limit?: number): ChangeRecord[];
  readonly latestSequence: string | undefined;
  onAppend(listener: () => void): () => void;
}

export interface StreamChange {
  readonly keys: Record<string, unknown>;
  readonly newImage?: Record<string, unknown>;
  readonly oldImage?: Record<string, unknown>;
}

export interface StreamConsumer {
  readonly name: string;
  handle(changes: readonly StreamChange[]): Promise<unknown>;
}

export interface StreamPumpOptions {
  readonly source: ChangeSource;
  readonly consumers: readonly StreamConsumer[];
  readonly logger?: AppLogger;
  /** Batching window (ms), like MaximumBatchingWindowInSeconds. */
  readonly windowMs?: number;
  /** Records per batch, like BatchSize. */
  readonly batchSize?: number;
  /** Start after this sequence (default: LATEST, the newest record when the pump starts). */
  readonly startAfter?: string;
}

export class StreamPump {
  private checkpoint: string | undefined;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<void> | null = null;
  private unsubscribe: (() => void) | null = null;
  private stopped = false;
  /** Records delivered so far (tests). */
  delivered = 0;

  constructor(private readonly options: StreamPumpOptions) {
    this.checkpoint = options.startAfter ?? options.source.latestSequence;
  }

  start(): this {
    this.unsubscribe = this.options.source.onAppend(() => this.wake());
    return this;
  }

  private wake(): void {
    if (this.stopped || this.timer || this.running) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.pump();
    }, this.options.windowMs ?? 50);
  }

  private pump(): Promise<void> {
    if (this.running) return this.running;
    this.running = (async () => {
      // Yield first: with an empty feed the body would otherwise finish (and clear `running`) synchronously, before
      // this assignment, leaving a settled promise in `running` forever: drain() then spins on it (CP-124).
      await Promise.resolve();
      try {
        for (;;) {
          const batch = this.options.source.read(this.checkpoint, this.options.batchSize ?? 100);
          if (batch.length === 0) break;
          this.checkpoint = batch[batch.length - 1].sequenceNumber;
          const changes: StreamChange[] = batch.map((r) => ({
            keys: r.keys,
            ...(r.newImage ? { newImage: r.newImage } : {}),
            ...(r.oldImage ? { oldImage: r.oldImage } : {}),
          }));
          for (const consumer of this.options.consumers) {
            try {
              await consumer.handle(changes);
            } catch (err) {
              this.options.logger?.error('stream consumer failed', { consumer: consumer.name, error: (err as Error).message });
            }
          }
          this.delivered += batch.length;
        }
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  /** Delivers everything appended so far and waits for the consumers (tests, shutdown). */
  async drain(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    while (this.running) await this.running;
    await this.pump();
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribe?.();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
