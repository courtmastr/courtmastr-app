// Volunteer session tokens (ADR-001 4.4, DDB section 1 VolunteerSession, SEC-04).
//   cmv1~<payload b64url JSON>~<HMAC-SHA256 b64url>
//   payload: {t: tournamentId, r: role, m: mode, sid: sessionId, rev: pinRevision, iat, exp (epoch ms)}
// The token is opaque to clients and never stored anywhere server-side; the VSESS item holds only the session id and
// revision. `~` keeps the token from ever looking like a JWT, so it can never reach the Cognito verifier.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { ID_PATTERN } from '../data/keys';

export const TOKEN_PREFIX = 'cmv1';
const SEPARATOR = '~';
/** Tokens live 2 h and can be refreshed until 12 h after the PIN exchange. */
export const TOKEN_TTL_MS = 2 * 3600_000;
export const REFRESH_WINDOW_MS = 12 * 3600_000;
const MAX_TOKEN_LENGTH = 1024;

export type VolunteerRole = 'scorekeeper' | 'checkin';
export type VolunteerMode = 'staff' | 'kiosk';

export interface VolunteerTokenPayload {
  readonly tournamentId: string;
  readonly role: VolunteerRole;
  readonly mode: VolunteerMode;
  readonly sessionId: string;
  readonly pinRevision: number;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
}

export class InvalidVolunteerToken extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'InvalidVolunteerToken';
  }
}

const sign = (key: string, encodedPayload: string): Buffer => createHmac('sha256', key).update(`${TOKEN_PREFIX}${SEPARATOR}${encodedPayload}`).digest();

export const signVolunteerToken = (payload: VolunteerTokenPayload, key: string): string => {
  const body = {
    t: payload.tournamentId,
    r: payload.role,
    m: payload.mode,
    sid: payload.sessionId,
    rev: payload.pinRevision,
    iat: payload.issuedAtMs,
    exp: payload.expiresAtMs,
  };
  const encoded = Buffer.from(JSON.stringify(body)).toString('base64url');
  return [TOKEN_PREFIX, encoded, sign(key, encoded).toString('base64url')].join(SEPARATOR);
};

/** True for strings shaped like a volunteer token (cheap pre-check, no crypto). */
export const looksLikeVolunteerToken = (token: string): boolean => token.startsWith(`${TOKEN_PREFIX}${SEPARATOR}`);

/**
 * Checks the shape, the signature (constant time) and the expiry, and returns the claims. Does not check revocation:
 * that needs the VSESS item and the current pinRevision (see verifier.ts).
 */
export const verifyVolunteerTokenSignature = (token: string, keys: readonly string[], nowMs: number): VolunteerTokenPayload => {
  if (token.length > MAX_TOKEN_LENGTH) throw new InvalidVolunteerToken('token too long');
  const parts = token.split(SEPARATOR);
  if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX || !/^[A-Za-z0-9_-]+$/.test(parts[1]) || !/^[A-Za-z0-9_-]+$/.test(parts[2])) {
    throw new InvalidVolunteerToken('malformed token');
  }
  const provided = Buffer.from(parts[2], 'base64url');
  const valid = keys.some((key) => {
    const expected = sign(key, parts[1]);
    return expected.length === provided.length && timingSafeEqual(expected, provided);
  });
  if (!valid) throw new InvalidVolunteerToken('bad signature');

  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    throw new InvalidVolunteerToken('unreadable payload');
  }
  const { t, r, m, sid, rev, iat, exp } = raw;
  if (typeof t !== 'string' || !ID_PATTERN.test(t) || typeof sid !== 'string' || !ID_PATTERN.test(sid)) throw new InvalidVolunteerToken('bad ids');
  if (r !== 'scorekeeper' && r !== 'checkin') throw new InvalidVolunteerToken('bad role');
  if (m !== 'staff' && m !== 'kiosk') throw new InvalidVolunteerToken('bad mode');
  if (m === 'kiosk' && r !== 'checkin') throw new InvalidVolunteerToken('kiosk mode requires the checkin role');
  if (!Number.isSafeInteger(rev) || !Number.isSafeInteger(iat) || !Number.isSafeInteger(exp)) throw new InvalidVolunteerToken('bad numbers');
  if ((exp as number) <= nowMs) throw new InvalidVolunteerToken('expired');
  if ((exp as number) - (iat as number) > REFRESH_WINDOW_MS) throw new InvalidVolunteerToken('lifetime too long');
  return { tournamentId: t, role: r, mode: m, sessionId: sid, pinRevision: rev as number, issuedAtMs: iat as number, expiresAtMs: exp as number };
};
