// Step 6 (ADR-001 4.4, DDB section 5.6): fixed-window DynamoDB counters per x-courtmastr-rate-limit.
//   UpdateItem RL#<bucket>#<subject> / W#<windowStart>
//   ADD n :1  SET expiresAt = :windowEnd + 3600
//   CONDITION attribute_not_exists(n) OR n < :limit
// The bucket is the operationId; the subject follows the spec's `key` (sub, session, credential, credential+ip,
// tournament, ip, partner). Over the limit -> 429 with Retry-After.
// Partner keys (INT-02, #232) additionally get one quota per credential across all operations (bucket `partnerKey`,
// subject `partner:<credentialId>`), so one partner cannot starve the others; no other caller touches that counter.
import { createHash } from 'node:crypto';
import type { OperationId, RateLimit } from '@courtmastr/api-schema';
import { principalScope, type Principal } from '../auth/principal';
import type { AppDeps } from '../context';
import { keys } from '../data/keys';
import { isConditionalCheckFailed } from '../data/table';
import { ApiError } from '../http/problem';
import type { ApiRequest } from '../http/types';

/**
 * The address a per-IP limit counts: an IPv4 address as is, an IPv6 address as its /64 prefix. One IPv6 subscriber
 * owns a whole /64, so counting full addresses would give a single client unlimited identities.
 */
export const ipLimitKey = (ip: string): string => {
  const address = ip.trim().toLowerCase().split('%')[0] ?? '';
  if (!address.includes(':') || address.includes('.')) return address;
  const [head = '', tail] = address.split('::');
  const headGroups = head ? head.split(':') : [];
  const tailGroups = tail ? tail.split(':') : [];
  const groups = tail === undefined ? headGroups : [...headGroups, ...Array<string>(Math.max(0, 8 - headGroups.length - tailGroups.length)).fill('0'), ...tailGroups];
  if (groups.length !== 8) return address;
  // IPv4-mapped in hex form (::ffff:102:304) is one IPv4 client, not a shared /64.
  if (groups.slice(0, 5).every((group) => /^0+$/.test(group)) && groups[5] === 'ffff') return address;
  return `${groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, '')).join(':')}::/64`;
};

export const hashIp = (ip: string, salt: string): string => createHash('sha256').update(`${salt}|${ipLimitKey(ip)}`).digest('hex').slice(0, 16);

/** The counter subject for a rate-limit key; never contains '#'. */
export const rateLimitSubject = (key: string, principal: Principal, request: ApiRequest, salt: string): string => {
  const ip = `ip:${hashIp(request.sourceIp, salt)}`;
  const credential = principalScope(principal) ?? ip;
  switch (key) {
    case 'sub':
      return principal.kind === 'user' ? (principal.userId ?? `sub:${principal.sub}`) : credential;
    case 'session':
      return principal.kind === 'volunteer' ? `vol:${principal.sessionId}` : credential;
    case 'credential':
      return credential;
    case 'credential+ip':
      return credential === ip ? ip : `${credential}:${ip}`;
    case 'tournament':
      return request.pathParams.tournamentId ? `t:${request.pathParams.tournamentId}` : credential;
    case 'partner':
      // Per credential. Any other caller falls back to its own credential scope (never a shared subject).
      return principal.kind === 'partner' ? `partner:${principal.credentialId}` : credential;
    case 'ip':
      return ip;
    default:
      // Unknown key kinds fall back to the most specific subject rather than disabling the limit.
      return `${credential}:${ip}`;
  }
};

export const effectiveRateLimit = (operationId: OperationId, specLimit: RateLimit | null, deps: AppDeps): RateLimit | null => {
  const overrides = deps.rateLimitOverrides;
  if (overrides && Object.prototype.hasOwnProperty.call(overrides, operationId)) return overrides[operationId] ?? null;
  return specLimit;
};

/** Default quota of one partner credential: 600 requests per minute over all operations. */
export const PARTNER_RATE_LIMIT: RateLimit = { key: 'partner', limit: 600, windowSeconds: 60 };
/** The counter bucket of the per-credential partner quota (not an operationId, so it never collides with one). */
export const PARTNER_RATE_BUCKET = 'partnerKey';

/** Days a partner usage counter is kept (TTL). */
export const PARTNER_USAGE_RETENTION_DAYS = 400;

/**
 * Counts one partner request on the credential's daily usage item (#232): `requests`, or `throttled` when the quota
 * refused it. Best effort: a failed counter write is logged and never fails the request.
 */
export const recordPartnerUsage = async (credentialId: string, outcome: 'requests' | 'throttled', deps: AppDeps): Promise<void> => {
  const now = deps.clock.now();
  const day = now.toISOString().slice(0, 10);
  try {
    await deps.table.update({
      Key: { ...keys.partnerUsage(credentialId, day) },
      UpdateExpression: 'ADD #n :one SET #exp = if_not_exists(#exp, :exp), #type = :type, #day = :day',
      ExpressionAttributeNames: { '#n': outcome, '#exp': 'expiresAt', '#type': 'type', '#day': 'day' },
      ExpressionAttributeValues: { ':one': 1, ':exp': Math.floor(now.getTime() / 1000) + PARTNER_USAGE_RETENTION_DAYS * 86400, ':type': 'PartnerUsage', ':day': day },
    });
  } catch (err) {
    deps.logger.warn('partner usage counter write failed', { credentialId, error: err instanceof Error ? err.message : String(err) });
  }
};

/** The per-credential quota of a partner principal, and its daily usage counter; no-op for every other caller. */
export const enforcePartnerQuota = async (principal: Principal, request: ApiRequest, deps: AppDeps): Promise<void> => {
  if (principal.kind !== 'partner') return;
  const limit = deps.partnerRateLimit === undefined ? PARTNER_RATE_LIMIT : deps.partnerRateLimit;
  try {
    await enforceRateLimit(PARTNER_RATE_BUCKET, limit, principal, request, deps);
  } catch (err) {
    if (err instanceof ApiError && err.status === 429) await recordPartnerUsage(principal.credentialId, 'throttled', deps);
    throw err;
  }
  await recordPartnerUsage(principal.credentialId, 'requests', deps);
};

export const enforceRateLimit = async (
  operationId: OperationId | typeof PARTNER_RATE_BUCKET,
  limit: RateLimit | null,
  principal: Principal,
  request: ApiRequest,
  deps: AppDeps,
): Promise<void> => {
  // `counts: failures`: the handler counts failed attempts itself (PIN exchange lockout buckets).
  if (!limit || limit.counts === 'failures') return;
  await enforceSubjectRateLimit(operationId, limit, rateLimitSubject(limit.key, principal, request, deps.ipHashSalt), deps);
};

/** One fixed-window counter for an explicit subject (handlers that limit by something only they can see, e.g. a display key). */
export const enforceSubjectRateLimit = async (bucket: string, limit: RateLimit, subject: string, deps: AppDeps): Promise<void> => {
  const nowSeconds = Math.floor(deps.clock.now().getTime() / 1000);
  const windowStart = Math.floor(nowSeconds / limit.windowSeconds) * limit.windowSeconds;
  const windowEnd = windowStart + limit.windowSeconds;
  try {
    await deps.table.update({
      Key: { ...keys.rateCounter(bucket, subject, windowStart) },
      UpdateExpression: 'ADD #n :one SET #exp = :exp, #type = :type',
      ConditionExpression: 'attribute_not_exists(#n) OR #n < :limit',
      ExpressionAttributeNames: { '#n': 'n', '#exp': 'expiresAt', '#type': 'type' },
      ExpressionAttributeValues: { ':one': 1, ':exp': windowEnd + 3600, ':limit': limit.limit, ':type': 'RateCounter' },
    });
  } catch (err) {
    if (!isConditionalCheckFailed(err)) throw err;
    const retryAfter = Math.max(1, windowEnd - nowSeconds);
    throw new ApiError(429, 'RATE_LIMITED', {
      detail: `Rate limit of ${limit.limit} per ${limit.windowSeconds}s exceeded.`,
      headers: { 'retry-after': String(retryAfter) },
    });
  }
};
