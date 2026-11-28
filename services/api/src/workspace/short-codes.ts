// Short typeable codes (tournament join codes, player codes): upper-case letters and digits without the look-alikes
// 0, O, 1, I and L (keys.SHORT_CODE_PATTERN). A code is claimed with a conditional put on its own CLAIM item, so two
// owners can never hold one code; the claim item names the owner.
import { createHash, randomBytes } from 'node:crypto';
import type { RequestContext } from '../context';
import type { TableKey } from '../data/keys';
import { isConditionalCheckFailed } from '../data/table';

export const SHORT_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

const fromBytes = (bytes: Buffer, length: number): string =>
  Array.from(bytes.subarray(0, length), (b) => SHORT_CODE_ALPHABET[b % SHORT_CODE_ALPHABET.length]).join('');

/** A stable candidate code for `seed` (attempt 0, 1, ... give different codes when one is taken). */
export const derivedCode = (domain: string, seed: string, attempt: number, length: number): string =>
  fromBytes(createHash('sha256').update(`${domain}:${seed}:${attempt}`).digest(), length);

/** A random code (player codes: not derivable from public IDs). */
export const randomCode = (length: number): string => fromBytes(randomBytes(length), length);

/** Upper-cases and drops spaces and hyphens; null when the rest is not a code of `length` characters. */
export const normalizeShortCode = (raw: string, length: number): string | null => {
  const compact = raw.replace(/[\s-]/g, '').toUpperCase();
  if (compact.length !== length) return null;
  return [...compact].every((c) => SHORT_CODE_ALPHABET.includes(c)) ? compact : null;
};

/** "SGP4K7" -> "SGP-4K7"; "ABCD2345" -> "ABCD-2345". */
export const formatShortCode = (code: string): string => {
  const half = Math.ceil(code.length / 2);
  return `${code.slice(0, half)}-${code.slice(half)}`;
};

/**
 * Claims the first free code from `candidates` for `owner` (or returns the one it already holds). The claim item
 * carries `owned` and is written with attribute_not_exists, so a concurrent claimer of the same code loses cleanly.
 */
export const claimShortCode = async (
  ctx: RequestContext,
  candidates: readonly string[],
  keyOf: (code: string) => TableKey,
  isMine: (item: Record<string, unknown>) => boolean,
  owned: Record<string, unknown>,
): Promise<string | null> => {
  for (const code of candidates) {
    const key = keyOf(code);
    const existing = await ctx.deps.table.get(key, { consistent: true });
    if (existing) {
      if (isMine(existing)) return code;
      continue;
    }
    try {
      await ctx.deps.table.put({ Item: { ...key, ...owned, code, createdAt: ctx.now.toISOString() }, ConditionExpression: 'attribute_not_exists(PK)' });
      return code;
    } catch (err) {
      if (!isConditionalCheckFailed(err)) throw err;
      const winner = await ctx.deps.table.get(key, { consistent: true });
      if (winner && isMine(winner)) return code;
    }
  }
  return null;
};
