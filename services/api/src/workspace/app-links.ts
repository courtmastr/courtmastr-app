// App link codes (mobile MVP): the signed, expiring payload of the venue check-in QR poster and the court scorer QR
// sticker. Stateless, like live tickets: no table write, nothing to clean up.
//   cml1.<payload b64url JSON>.<HMAC-SHA256 b64url>
//   payload: {k: 'v' | 'c', t: tournamentId, c?: courtId, exp: epoch ms}
// The HMAC key is derived from the volunteer session key with its own domain label, so a code never verifies as a
// volunteer token or a live ticket, and no new secret is needed. Rotation: any of the whitespace-separated keys.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { ID_PATTERN } from '../data/keys';

export const APP_LINK_PREFIX = 'cml1';
const DOMAIN = 'courtmastr/app-link/v1';
const MAX_CODE_LENGTH = 512;

export type AppLinkKind = 'venue_check_in' | 'court_scorer';

/** Hours a code works when the request names none, and the most it may ask for. */
export const APP_LINK_HOURS: Record<AppLinkKind, { readonly default: number; readonly max: number }> = {
  venue_check_in: { default: 12, max: 72 },
  court_scorer: { default: 24, max: 168 },
};

export interface AppLinkClaims {
  readonly kind: AppLinkKind;
  readonly tournamentId: string;
  readonly courtId: string | null;
  readonly expiresAtMs: number;
}

export class InvalidAppLink extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'InvalidAppLink';
  }
}

const KIND_CODE: Record<AppLinkKind, string> = { venue_check_in: 'v', court_scorer: 'c' };

const linkKey = (sessionKey: string): Buffer => createHmac('sha256', sessionKey).update(DOMAIN).digest();
const mac = (sessionKey: string, encoded: string): Buffer => createHmac('sha256', linkKey(sessionKey)).update(`${APP_LINK_PREFIX}.${encoded}`).digest();

/** The usable keys of the session secret, current first (same rotation rule as volunteer sessions). */
export const signingKeys = (raw: string): string[] => {
  const parsed = raw.split(/\s+/).filter((k) => k.length >= 32);
  if (parsed.length === 0) throw new Error('volunteerSessionKey has no usable key');
  return parsed;
};

export const signAppLink = (claims: AppLinkClaims, sessionKey: string): string => {
  const payload = { k: KIND_CODE[claims.kind], t: claims.tournamentId, ...(claims.courtId ? { c: claims.courtId } : {}), exp: claims.expiresAtMs };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${APP_LINK_PREFIX}.${encoded}.${mac(sessionKey, encoded).toString('base64url')}`;
};

/** Shape, constant-time signature check against any key, then claims and expiry. */
export const verifyAppLink = (code: string, sessionKeys: readonly string[], nowMs: number): AppLinkClaims => {
  if (code.length > MAX_CODE_LENGTH) throw new InvalidAppLink('too long');
  const parts = code.split('.');
  if (parts.length !== 3 || parts[0] !== APP_LINK_PREFIX) throw new InvalidAppLink('malformed');
  const [, encoded, signature] = parts;
  const given = Buffer.from(signature, 'base64url');
  const valid = sessionKeys.some((key) => {
    const expected = mac(key, encoded);
    return expected.length === given.length && timingSafeEqual(expected, given);
  });
  if (!valid) throw new InvalidAppLink('bad signature');
  let payload: { k?: unknown; t?: unknown; c?: unknown; exp?: unknown };
  try {
    payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as typeof payload;
  } catch {
    throw new InvalidAppLink('malformed payload');
  }
  const kind = payload.k === 'v' ? 'venue_check_in' : payload.k === 'c' ? 'court_scorer' : null;
  if (!kind || typeof payload.t !== 'string' || !ID_PATTERN.test(payload.t) || typeof payload.exp !== 'number') throw new InvalidAppLink('malformed claims');
  const courtId = typeof payload.c === 'string' && ID_PATTERN.test(payload.c) ? payload.c : null;
  if ((kind === 'court_scorer') !== (courtId !== null)) throw new InvalidAppLink('malformed claims');
  if (payload.exp <= nowMs) throw new InvalidAppLink('expired');
  return { kind, tournamentId: payload.t, courtId, expiresAtMs: payload.exp };
};

/** `<first app origin>/l/<code>`: the URL printed in the QR code (universal link / app link, web fallback). */
export const appLinkUrl = (appOrigins: readonly string[], code: string): string => {
  const origin = (appOrigins.find((o) => o.startsWith('https://')) ?? appOrigins[0] ?? 'https://courtmastr.app').replace(/\/+$/, '');
  return `${origin}/l/${code}`;
};
