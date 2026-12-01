// PostToConnection behind an interface: API Gateway's Management API in AWS, the dev runner's WebSocket server
// locally, a recorder in tests. A connection that no longer exists throws GoneConnection (HTTP 410 GoneException).
import { Agent } from 'node:https';
import { ApiGatewayManagementApiClient, DeleteConnectionCommand, PostToConnectionCommand } from '@aws-sdk/client-apigatewaymanagementapi';

/**
 * Sockets the Management API client may hold open. The SDK default (50) queued a 200-viewer fan-out behind four
 * rounds of TLS handshakes (3-10 s per score on staging); kept-alive sockets let one broadcast post to every
 * subscriber at once and reuse the connections across warm invocations.
 */
export const POST_MAX_SOCKETS = 256;

/** A connection id API Gateway never issues (ids are 16 base64 characters ending in '='), used only to open sockets. */
export const WARM_CONNECTION_ID = 'courtmastr-warmup';

export class GoneConnection extends Error {
  constructor(readonly connectionId: string) {
    super(`Connection ${connectionId} is gone`);
    this.name = 'GoneConnection';
  }
}

export interface PostToConnection {
  post(connectionId: string, data: string): Promise<void>;
  /** Closes the connection server-side (token expiry, 4401). */
  close(connectionId: string, code: number, reason: string): Promise<void>;
}

/** The Management API surface the poster needs (the real client, or a stub). */
export interface ManagementApiSender {
  send(command: PostToConnectionCommand | DeleteConnectionCommand): Promise<unknown>;
}

const isGone = (err: unknown): boolean => {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } } | null;
  return e?.name === 'GoneException' || e?.$metadata?.httpStatusCode === 410;
};

const isThrottled = (err: unknown): boolean => {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } } | null;
  return e?.name === 'TooManyRequestsException' || e?.name === 'LimitExceededException' || e?.$metadata?.httpStatusCode === 429;
};

/**
 * Throttled posts (429) are retried here with full jitter, inside a budget that keeps a score under the 2 s live gate.
 * The SDK's own retries share one token bucket across all 256 parallel posts, so a 200-viewer fan-out drained it and
 * dropped about 9% of updates; the SDK therefore makes one attempt and this loop owns the retries.
 */
export const THROTTLE_RETRY_BUDGET_MS = 1_200;
const THROTTLE_BASE_DELAY_MS = 50;
const THROTTLE_MAX_DELAY_MS = 400;

export interface PosterTiming {
  sleep: (ms: number) => Promise<void>;
  random: () => number;
  now: () => number;
}

const realTiming: PosterTiming = {
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  random: Math.random,
  now: Date.now,
};

export class ApiGatewayPoster implements PostToConnection {
  private readonly client: ManagementApiSender;

  /** @param endpoint `https://{api-id}.execute-api.{region}.amazonaws.com/{stage}` */
  constructor(endpoint: string, client?: ManagementApiSender, private readonly timing: PosterTiming = realTiming) {
    this.client =
      client ??
      (new ApiGatewayManagementApiClient({
        endpoint,
        maxAttempts: 1,
        requestHandler: { httpsAgent: new Agent({ keepAlive: true, maxSockets: POST_MAX_SOCKETS }), connectionTimeout: 2_000, requestTimeout: 5_000 },
      }) as unknown as ManagementApiSender);
  }

  async post(connectionId: string, data: string): Promise<void> {
    const body = new TextEncoder().encode(data);
    const deadline = this.timing.now() + THROTTLE_RETRY_BUDGET_MS;
    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.client.send(new PostToConnectionCommand({ ConnectionId: connectionId, Data: body }));
        return;
      } catch (err) {
        if (isGone(err)) throw new GoneConnection(connectionId);
        if (!isThrottled(err)) throw err;
        const delay = Math.floor(this.timing.random() * Math.min(THROTTLE_MAX_DELAY_MS, THROTTLE_BASE_DELAY_MS * 2 ** attempt));
        if (this.timing.now() + delay >= deadline) throw err;
        await this.timing.sleep(delay);
      }
    }
  }

  /**
   * Opens up to `sockets` kept-alive TLS connections to the Management API before the first fan-out needs them. A
   * cold broadcaster otherwise pays every handshake inside its first broadcast (1.5 s for 200 viewers on staging, vs
   * 0.66 s warm). Each request names a connection that cannot exist, so API Gateway answers it (410 or 400) without
   * reaching any viewer; the answer is ignored. One attempt each, no throttle retries: warming is best effort.
   */
  async warm(sockets: number): Promise<void> {
    const probe = new TextEncoder().encode('{}');
    await Promise.all(
      Array.from({ length: sockets }, () =>
        this.client.send(new PostToConnectionCommand({ ConnectionId: WARM_CONNECTION_ID, Data: probe })).then(
          () => undefined,
          () => undefined,
        ),
      ),
    );
  }

  /** API Gateway has no close code on DeleteConnection; clients see 1006 and reconnect with a fresh token. */
  async close(connectionId: string): Promise<void> {
    try {
      await this.client.send(new DeleteConnectionCommand({ ConnectionId: connectionId }));
    } catch (err) {
      if (!isGone(err)) throw err;
    }
  }
}

/** Test double: records every message; listed ids are gone. */
export class RecordingPoster implements PostToConnection {
  readonly sent: { connectionId: string; message: Record<string, unknown> }[] = [];
  readonly closed: { connectionId: string; code: number }[] = [];
  readonly gone = new Set<string>();

  async post(connectionId: string, data: string): Promise<void> {
    if (this.gone.has(connectionId)) throw new GoneConnection(connectionId);
    this.sent.push({ connectionId, message: JSON.parse(data) as Record<string, unknown> });
  }

  async close(connectionId: string, code: number): Promise<void> {
    this.closed.push({ connectionId, code });
  }
}
