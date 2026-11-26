// Step 6 (ADR-001 4.4, DDB section 5.6): fixed-window DynamoDB counters per x-courtmastr-rate-limit.
//   UpdateItem RL#<bucket>#<subject> / W#<windowStart>
//   ADD n :1  SET expiresAt = :windowEnd + 3600
//   CONDITION attribute_not_exists(n) OR n < :limit
// The bucket is the operationId; the subject follows the spec's `key` (sub, session, credential, credential+ip,
// tournament, ip). Over the limit -> 429 with Retry-After.
import { createHash } from 'node:crypto';
import type { OperationId, RateLimit } from '@courtmastr/api-schema';
import { principalScope, type Principal } from '../auth/principal';
import type { AppDeps } from '../context';
import { keys } from '../data/keys';
import { isConditionalCheckFailed } from '../data/table';
import { ApiError } from '../http/problem';
import type { ApiRequest } from '../http/types';

export const hashIp = (ip: string, salt: string): string => createHash('sha256').update(`${salt}|${ip}`).digest('hex').slice(0, 16);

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

export const enforceRateLimit = async (
  operationId: OperationId,
  limit: RateLimit | null,
  principal: Principal,
  request: ApiRequest,
  deps: AppDeps,
): Promise<void> => {
  // `counts: failures`: the handler counts failed attempts itself (PIN exchange lockout buckets).
  if (!limit || limit.counts === 'failures') return;
  const nowSeconds = Math.floor(deps.clock.now().getTime() / 1000);
  const windowStart = Math.floor(nowSeconds / limit.windowSeconds) * limit.windowSeconds;
  const windowEnd = windowStart + limit.windowSeconds;
  const subject = rateLimitSubject(limit.key, principal, request, deps.ipHashSalt);
  try {
    await deps.table.update({
      Key: { ...keys.rateCounter(operationId, subject, windowStart) },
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
