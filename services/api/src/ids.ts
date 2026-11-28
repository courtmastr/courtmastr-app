// Clock and ID sources, injectable so tests can control time (rate-limit windows, idempotency TTLs).
import { createHash, randomBytes } from 'node:crypto';

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** A ULID: 48-bit millisecond time + 80 random bits, Crockford base32. Sortable and matches the Id pattern. */
export const ulid = (time: number = Date.now()): string => {
  let timePart = '';
  let t = time;
  for (let i = 0; i < 10; i += 1) {
    timePart = CROCKFORD[t % 32] + timePart;
    t = Math.floor(t / 32);
  }
  const random = randomBytes(16);
  let randomPart = '';
  for (let i = 0; i < 16; i += 1) randomPart += CROCKFORD[random[i] % 32];
  return timePart + randomPart;
};

export interface IdSource {
  next(): string;
}

export const ulidSource = (clock: Clock = systemClock): IdSource => ({ next: () => ulid(clock.now().getTime()) });

export const isoNow = (clock: Clock): string => clock.now().toISOString();
export const epochSeconds = (clock: Clock): number => Math.floor(clock.now().getTime() / 1000);

/**
 * The API match id of a migrated bracket match (DDB section 1, MatchRef): base64url of the first 16 bytes of
 * SHA-256 over `t|scope|bracketMatchId`. Deterministic, so a rerun of the ETL produces the same ids (DDB 10.2 step 10).
 */
export const migratedMatchId = (tournamentId: string, scope: string, bracketMatchId: string): string =>
  createHash('sha256').update(`${tournamentId}|${scope}|${bracketMatchId}`).digest().subarray(0, 16).toString('base64url');
