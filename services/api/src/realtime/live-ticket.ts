// Public live tickets (ADR-001 section 9 O4, DDB Q1): a short-lived, tournament-bound credential that lets an
// anonymous viewer open a WebSocket connection to `tournament/{t}` and receive public projections only. Off by
// default (PUBLIC_WS_ENABLED); public viewers poll the CloudFront read models instead.
//   cmlt1.<payload b64url JSON>.<HMAC-SHA256 b64url>
//   payload: {t: tournamentId, tid: ticketId, exp: epoch ms}
// The HMAC key is derived from the volunteer session key with a domain label, so a ticket can never verify as a
// volunteer token (different key and prefix) and no new secret is needed.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { ID_PATTERN } from '../data/keys';

export const LIVE_TICKET_PREFIX = 'cmlt1';
/** A ticket must be used to connect within this window; the connection itself lives up to 2 h (API Gateway). */
export const LIVE_TICKET_TTL_MS = 10 * 60_000;
/** Open connections per ticket (spec x-websocket limits.maxConnectionsPerPublicTicket). */
export const MAX_CONNECTIONS_PER_TICKET = 2;
const MAX_TICKET_LENGTH = 512;
const DOMAIN = 'courtmastr/live-ticket/v1';

export interface LiveTicketClaims {
  readonly tournamentId: string;
  readonly ticketId: string;
  readonly expiresAtMs: number;
}

export class InvalidLiveTicket extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'InvalidLiveTicket';
  }
}

const ticketKey = (sessionKey: string): Buffer => createHmac('sha256', sessionKey).update(DOMAIN).digest();
const mac = (sessionKey: string, encoded: string): Buffer => createHmac('sha256', ticketKey(sessionKey)).update(`${LIVE_TICKET_PREFIX}.${encoded}`).digest();

export const looksLikeLiveTicket = (token: string): boolean => token.startsWith(`${LIVE_TICKET_PREFIX}.`);

export const signLiveTicket = (claims: LiveTicketClaims, sessionKey: string): string => {
  const encoded = Buffer.from(JSON.stringify({ t: claims.tournamentId, tid: claims.ticketId, exp: claims.expiresAtMs })).toString('base64url');
  return `${LIVE_TICKET_PREFIX}.${encoded}.${mac(sessionKey, encoded).toString('base64url')}`;
};

/** Shape, constant-time signature check against any of `sessionKeys` (rotation), then expiry. */
export const verifyLiveTicket = (token: string, sessionKeys: readonly string[], nowMs: number): LiveTicketClaims => {
  if (token.length > MAX_TICKET_LENGTH || !looksLikeLiveTicket(token)) throw new InvalidLiveTicket('not a live ticket');
  const parts = token.split('.');
  if (parts.length !== 3) throw new InvalidLiveTicket('malformed');
  const [, encoded, signature] = parts;
  const given = Buffer.from(signature, 'base64url');
  const valid = sessionKeys.some((key) => {
    const expected = mac(key, encoded);
    return expected.length === given.length && timingSafeEqual(expected, given);
  });
  if (!valid) throw new InvalidLiveTicket('bad signature');
  let payload: { t?: unknown; tid?: unknown; exp?: unknown };
  try {
    payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as typeof payload;
  } catch {
    throw new InvalidLiveTicket('malformed payload');
  }
  if (typeof payload.t !== 'string' || !ID_PATTERN.test(payload.t) || typeof payload.tid !== 'string' || !ID_PATTERN.test(payload.tid) || typeof payload.exp !== 'number') {
    throw new InvalidLiveTicket('malformed claims');
  }
  if (payload.exp <= nowMs) throw new InvalidLiveTicket('expired');
  return { tournamentId: payload.t, ticketId: payload.tid, expiresAtMs: payload.exp };
};
