// Volunteer PIN hashing (ADR-001 4.4, DDB section 1 VolunteerSecret, SEC-05).
//   stored:  scrypt$<N>$<r>$<p>$<salt b64url>$<hash b64url>
//   input:   HMAC-SHA256(pepper, pin): the pepper lives in SSM, never in the table, so a table dump alone cannot be
//            brute-forced offline even though 6-8 digit PINs have a small keyspace.
// There is no masked PIN and no ciphertext (owner decision O8: hash-only, no reveal).
import { createHmac, randomBytes, randomInt, scrypt as scryptCallback, scryptSync, timingSafeEqual, type ScryptOptions } from 'node:crypto';

export const PIN_PATTERN = /^\d{6,8}$/;
export const GENERATED_PIN_LENGTH = 6;

export interface ScryptCost {
  readonly N: number;
  readonly r: number;
  readonly p: number;
}

/** Production cost: ~16 MiB and a few tens of ms per hash on a 512 MB arm64 Lambda. */
export const DEFAULT_SCRYPT_COST: ScryptCost = { N: 2 ** 14, r: 8, p: 1 };
/** Cheap cost for tests and the local runner (the format records the cost, so hashes stay verifiable). */
export const TEST_SCRYPT_COST: ScryptCost = { N: 2 ** 10, r: 8, p: 1 };

const KEY_LENGTH = 32;
const SALT_BYTES = 16;

const scrypt = (password: Buffer, salt: Buffer, cost: ScryptCost): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const options: ScryptOptions = { N: cost.N, r: cost.r, p: cost.p, maxmem: 128 * cost.N * cost.r * 2 + 1024 * 1024 };
    scryptCallback(password, salt, KEY_LENGTH, options, (err, key) => (err ? reject(err) : resolve(key)));
  });

const peppered = (pin: string, pepper: string): Buffer => createHmac('sha256', pepper).update(pin, 'utf8').digest();

const formatHash = (cost: ScryptCost, salt: Buffer, key: Buffer): string =>
  ['scrypt', cost.N, cost.r, cost.p, salt.toString('base64url'), key.toString('base64url')].join('$');

/**
 * The stored hash with a caller-chosen 16-byte salt, synchronously. Only the Firestore ETL (E11) uses it: it derives
 * the salt from the pepper and the item, so a rerun writes byte-identical VolunteerSecret items (DDB 10.2 step 10).
 */
export const hashPinWithSalt = (pin: string, pepper: string, salt: Buffer, cost: ScryptCost = DEFAULT_SCRYPT_COST): string => {
  if (!PIN_PATTERN.test(pin)) throw new Error('PIN must be 6 to 8 digits');
  if (salt.length !== SALT_BYTES) throw new Error(`salt must be ${SALT_BYTES} bytes`);
  const options: ScryptOptions = { N: cost.N, r: cost.r, p: cost.p, maxmem: 128 * cost.N * cost.r * 2 + 1024 * 1024 };
  return formatHash(cost, salt, scryptSync(peppered(pin, pepper), salt, KEY_LENGTH, options));
};

export interface PinHasher {
  hash(pin: string): Promise<string>;
  /** Constant-time comparison. A malformed stored hash verifies as false. */
  verify(pin: string, stored: string): Promise<boolean>;
  /** Burns the same time as a real verification (unknown tournament / disabled role), so timing does not tell them apart. */
  verifyDummy(pin: string): Promise<false>;
}

export const createPinHasher = (getPepper: () => Promise<string>, cost: ScryptCost = DEFAULT_SCRYPT_COST): PinHasher => {
  const hash = async (pin: string): Promise<string> => {
    if (!PIN_PATTERN.test(pin)) throw new Error('PIN must be 6 to 8 digits');
    const salt = randomBytes(SALT_BYTES);
    const key = await scrypt(peppered(pin, await getPepper()), salt, cost);
    return formatHash(cost, salt, key);
  };

  const verify = async (pin: string, stored: string): Promise<boolean> => {
    const parts = stored.split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
    const [N, r, p] = parts.slice(1, 4).map(Number);
    if (![N, r, p].every((n) => Number.isInteger(n) && n > 0) || N > 2 ** 20) return false;
    const salt = Buffer.from(parts[4], 'base64url');
    const expected = Buffer.from(parts[5], 'base64url');
    if (expected.length !== KEY_LENGTH || !PIN_PATTERN.test(pin)) return false;
    const actual = await scrypt(peppered(pin, await getPepper()), salt, { N, r, p });
    return timingSafeEqual(actual, expected);
  };

  let dummy: Promise<string> | undefined;
  const verifyDummy = async (pin: string): Promise<false> => {
    dummy ??= hash('000000');
    await verify(PIN_PATTERN.test(pin) ? pin : '000000', await dummy);
    return false;
  };

  return { hash, verify, verifyDummy };
};

/**
 * Rejects PINs that the first guesses of any brute-force list would hit: one repeated digit, or a run of
 * consecutive digits up or down (123456, 987654). Length rules are already enforced by the schema pattern.
 */
export const isWeakPin = (pin: string): boolean => {
  if (/^(\d)\1+$/.test(pin)) return true;
  const digits = [...pin].map(Number);
  const steps = new Set(digits.slice(1).map((d, i) => (d - digits[i] + 10) % 10));
  return steps.size === 1 && (steps.has(1) || steps.has(9));
};

/** A uniformly random, non-weak PIN from the CSPRNG. */
export const generatePin = (length = GENERATED_PIN_LENGTH): string => {
  for (;;) {
    const pin = Array.from({ length }, () => String(randomInt(0, 10))).join('');
    if (!isWeakPin(pin)) return pin;
  }
};
