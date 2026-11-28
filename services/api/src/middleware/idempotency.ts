// Step 7a (DDB section 5.4): Idempotency-Key records.
//   key        IDEMP#<principal>#<Idempotency-Key> / IDEMP  (scoped by caller: no cross-caller replay or probing)
//   attributes status IN_PROGRESS|COMPLETED, requestHash (SHA-256 of method, path, canonical body), response (<= 8 KB),
//              token (this invocation's lock), lockExpiresAt, expiresAt (now + 72h, TTL)
// Flow: claim IN_PROGRESS with a conditional put -> run the handler -> record COMPLETED. Multi-item commands put the
// COMPLETED record inside their own TransactWriteItems (`completionItem`), so command and record commit atomically.
// Replay with the same hash returns the stored response (`Idempotent-Replayed: true`); a different hash -> 422;
// a concurrent in-flight retry -> 409. Failed attempts release the claim so the client can retry with the same key.
import { createHash, randomUUID } from 'node:crypto';
import { principalScope, type Principal } from '../auth/principal';
import type { AppDeps } from '../context';
import { keys, type TableKey } from '../data/keys';
import { isConditionalCheckFailed, type Item, type TransactItem } from '../data/table';
import { errors } from '../http/problem';
import type { ApiRequest, ApiResponse } from '../http/types';
import { hashIp } from './rate-limit';

export const IDEMPOTENCY_TTL_SECONDS = 72 * 3600;
const LOCK_SECONDS = 30;
const MAX_STORED_RESPONSE_BYTES = 8 * 1024;
/** Response headers worth replaying. */
const REPLAYED_HEADERS = ['etag', 'location'];

/** JSON with sorted object keys, so formatting and key order do not change the request hash. */
export const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
};

export const requestHash = (request: ApiRequest): string =>
  createHash('sha256').update(`${request.method}\n${request.path}\n${canonicalJson(request.body ?? null)}`).digest('hex');

interface StoredResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body?: unknown;
  readonly bodyOmitted?: boolean;
}

const storable = (response: ApiResponse): StoredResponse => {
  const headers: Record<string, string> = {};
  for (const name of REPLAYED_HEADERS) {
    const value = response.headers?.[name];
    if (value !== undefined) headers[name] = value;
  }
  const size = response.body === undefined ? 0 : Buffer.byteLength(JSON.stringify(response.body));
  return size <= MAX_STORED_RESPONSE_BYTES ? { status: response.status, headers, body: response.body } : { status: response.status, headers, bodyOmitted: true };
};

export class IdempotencyHandle {
  private completed = false;
  private storedBody: { readonly value: unknown } | null = null;

  constructor(
    readonly key: TableKey,
    readonly hash: string,
    readonly token: string,
    private readonly deps: AppDeps,
  ) {}

  get recordedInTransaction(): boolean {
    return this.completed;
  }

  /**
   * Stores `body` instead of the real response body, for responses that carry a one-time secret (a generated
   * volunteer PIN): the secret is never written to the table, and a replay returns the redacted body.
   */
  storeRedactedBody(body: unknown): void {
    this.storedBody = { value: body };
  }

  private completedItem(response: ApiResponse): Item {
    const nowSeconds = Math.floor(this.deps.clock.now().getTime() / 1000);
    const recorded = this.storedBody ? { ...response, body: this.storedBody.value } : response;
    return {
      ...this.key,
      type: 'Idempotency',
      status: 'COMPLETED',
      requestHash: this.hash,
      token: this.token,
      response: storable(recorded),
      expiresAt: nowSeconds + IDEMPOTENCY_TTL_SECONDS,
    };
  }

  /**
   * The COMPLETED record as a transaction item (DDB 5.4: item #1 of multi-item commands). Its condition fails if
   * another invocation took the claim over, so the command can never commit twice.
   */
  completionItem(response: ApiResponse): { item: TransactItem; onConditionFailed: () => Error } {
    this.completed = true;
    return {
      item: {
        Put: {
          TableName: this.deps.table.name,
          Item: this.completedItem(response),
          ConditionExpression: '#status = :inProgress AND #token = :token',
          ExpressionAttributeNames: { '#status': 'status', '#token': 'token' },
          ExpressionAttributeValues: { ':inProgress': 'IN_PROGRESS', ':token': this.token },
        },
      },
      onConditionFailed: () => errors.conflict('IDEMPOTENCY_IN_PROGRESS', 'A request with this Idempotency-Key is already being processed.'),
    };
  }

  /** Records the response after a single-item (or read-only) command. */
  async complete(response: ApiResponse): Promise<void> {
    if (this.completed) return;
    this.completed = true;
    await this.deps.table.put({
      Item: this.completedItem(response),
      ConditionExpression: '#status = :inProgress AND #token = :token',
      ExpressionAttributeNames: { '#status': 'status', '#token': 'token' },
      ExpressionAttributeValues: { ':inProgress': 'IN_PROGRESS', ':token': this.token },
    });
  }

  /**
   * Releases the claim after a failed attempt (best effort; the lock also expires on its own). It also runs when a
   * command transaction that carried the COMPLETED record was cancelled: the condition only deletes our own
   * IN_PROGRESS claim, never a committed record.
   */
  async release(): Promise<void> {
    try {
      await this.deps.table.delete({
        Key: { ...this.key },
        ConditionExpression: '#status = :inProgress AND #token = :token',
        ExpressionAttributeNames: { '#status': 'status', '#token': 'token' },
        ExpressionAttributeValues: { ':inProgress': 'IN_PROGRESS', ':token': this.token },
      });
    } catch (err) {
      if (!isConditionalCheckFailed(err)) throw err;
    }
  }
}

export type IdempotencyStart = { kind: 'proceed'; handle: IdempotencyHandle | null } | { kind: 'replay'; response: ApiResponse };

const replay = (stored: StoredResponse): ApiResponse => ({
  status: stored.status,
  headers: { ...stored.headers, 'idempotent-replayed': 'true' },
  body: stored.bodyOmitted ? undefined : stored.body,
});

export const beginIdempotency = async (principal: Principal, request: ApiRequest, deps: AppDeps, enabled: boolean): Promise<IdempotencyStart> => {
  const headerKey = request.headers['idempotency-key'];
  if (!enabled || !headerKey) return { kind: 'proceed', handle: null };
  const scope = principalScope(principal) ?? `ip:${hashIp(request.sourceIp, deps.ipHashSalt)}`;
  let key: TableKey;
  try {
    key = keys.idempotency(scope, headerKey);
  } catch {
    throw errors.badRequest('VALIDATION_FAILED', 'Idempotency-Key must be a UUID.', [{ pointer: 'idempotency-key', code: 'format' }]);
  }
  const hash = requestHash(request);
  const token = randomUUID();

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const nowSeconds = Math.floor(deps.clock.now().getTime() / 1000);
    const existing = await deps.table.get(key, { consistent: true });
    const live = existing && (existing.expiresAt as number) > nowSeconds;
    if (live) {
      if (existing.requestHash !== hash) {
        throw errors.unprocessable('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was used with a different request.');
      }
      if (existing.status === 'COMPLETED') return { kind: 'replay', response: replay(existing.response as StoredResponse) };
      if ((existing.lockExpiresAt as number) > nowSeconds) {
        throw errors.conflict('IDEMPOTENCY_IN_PROGRESS', 'A request with this Idempotency-Key is already being processed.');
      }
    }
    try {
      await deps.table.put({
        Item: {
          ...key,
          type: 'Idempotency',
          status: 'IN_PROGRESS',
          requestHash: hash,
          token,
          lockExpiresAt: nowSeconds + LOCK_SECONDS,
          expiresAt: nowSeconds + IDEMPOTENCY_TTL_SECONDS,
        },
        // New, expired (TTL lag), or an abandoned claim we just observed.
        ConditionExpression: existing
          ? '#token = :seenToken AND (#exp < :now OR (#status = :inProgress AND #lock < :now))'
          : 'attribute_not_exists(PK)',
        ...(existing
          ? {
              ExpressionAttributeNames: { '#token': 'token', '#exp': 'expiresAt', '#status': 'status', '#lock': 'lockExpiresAt' },
              ExpressionAttributeValues: { ':seenToken': existing.token, ':now': nowSeconds, ':inProgress': 'IN_PROGRESS' },
            }
          : {}),
      });
      return { kind: 'proceed', handle: new IdempotencyHandle(key, hash, token, deps) };
    } catch (err) {
      if (!isConditionalCheckFailed(err)) throw err;
      // Lost a race with a concurrent request using the same key: re-read once and report its state.
    }
  }
  throw errors.conflict('IDEMPOTENCY_IN_PROGRESS', 'A request with this Idempotency-Key is already being processed.');
};
