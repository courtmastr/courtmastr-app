// Step 7b (DDB section 5.5): optimistic concurrency. Every mutable item has `ver`; responses carry ETag "<ver>".
// If-Match sends it back: the handler conditions its write on `ver = :ifMatch` and answers 412 on mismatch.
// Operations whose spec marks If-Match required answer 428 when it is missing.
import type { HeaderRequirement } from '@courtmastr/api-schema';
import { errors } from '../http/problem';
import type { ApiRequest } from '../http/types';

const STRONG_ETAG = /^"(\d{1,15})"$/;

export const etag = (version: number): string => `"${version}"`;

/** Parses If-Match into a version; null when absent. Malformed values are a 400 (the spec pattern is ^"\d+"$). */
export const parseIfMatch = (request: ApiRequest, requirement: HeaderRequirement): number | null => {
  const raw = request.headers['if-match'];
  if (raw === undefined || requirement === 'none') {
    if (requirement === 'required') throw errors.preconditionRequired();
    return null;
  }
  const match = STRONG_ETAG.exec(raw.trim());
  if (!match) throw errors.badRequest('VALIDATION_FAILED', 'If-Match must be a strong ETag such as "3".', [{ pointer: 'if-match', code: 'pattern' }]);
  return Number(match[1]);
};

/** Throws 412 unless the expected version (when given) equals the current one. */
export const assertVersion = (expected: number | null, current: number, extensions?: Record<string, unknown>): void => {
  if (expected !== null && expected !== current) throw errors.preconditionFailed(undefined, extensions);
};

/** True when If-None-Match matches the current version (conditional GET -> 304). */
export const notModified = (request: ApiRequest, version: number): boolean => {
  const raw = request.headers['if-none-match'];
  if (!raw) return false;
  if (raw.trim() === '*') return true;
  return raw
    .split(',')
    .map((tag) => tag.trim().replace(/^W\//, ''))
    .includes(etag(version));
};
