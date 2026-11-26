// Credential verifiers. Production verifies Cognito access tokens with aws-jwt-verify; the local runner and the
// tests use the same library pointed at the local token issuer's JWKS. Volunteer session tokens are opaque HMAC
// tokens (ADR-001 4.4); the real verifier is src/volunteer/verifier.ts (signature, expiry, VSESS item, pinRevision).
import { CognitoJwtVerifier, JwtVerifier } from 'aws-jwt-verify';
import type { JsonObject } from 'aws-jwt-verify/safe-json-parse';

export interface AccessTokenClaims {
  readonly sub: string;
  readonly groups: readonly string[];
  readonly email?: string;
  /** Internal user id copied into the token by the Pre Token Generation trigger (DDB section 1, `custom:uid`). */
  readonly uid?: string;
}

export interface AccessTokenVerifier {
  /** Resolves the claims of a valid access token; rejects (any error) otherwise. */
  verify(token: string): Promise<AccessTokenClaims>;
}

export interface VolunteerSessionClaims {
  readonly tournamentId: string;
  readonly role: 'scorekeeper' | 'checkin';
  readonly mode: 'staff' | 'kiosk';
  readonly sessionId: string;
  readonly pinRevision: number;
  /** Token expiry (epoch ms). */
  readonly expiresAtMs: number;
}

export interface VolunteerTokenVerifier {
  verify(token: string): Promise<VolunteerSessionClaims>;
}

const stringArray = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []);

export const claimsFromPayload = (payload: JsonObject): AccessTokenClaims => {
  if (typeof payload.sub !== 'string' || payload.sub.length === 0) throw new Error('token has no sub');
  return {
    sub: payload.sub,
    groups: stringArray(payload['cognito:groups']),
    email: typeof payload.email === 'string' ? payload.email : undefined,
    uid: typeof payload['custom:uid'] === 'string' ? payload['custom:uid'] : undefined,
  };
};

/** Production: Cognito user pool access tokens (issuer, client, token_use, expiry, signature via the pool JWKS). */
export const createCognitoAccessTokenVerifier = (options: { userPoolId: string; clientId: string }): AccessTokenVerifier => {
  const verifier = CognitoJwtVerifier.create({ userPoolId: options.userPoolId, tokenUse: 'access', clientId: options.clientId });
  return { verify: async (token) => claimsFromPayload((await verifier.verify(token)) as unknown as JsonObject) };
};

export interface JwksVerifierOptions {
  readonly issuer: string;
  readonly clientId: string;
  /** Preloaded JWKS (the local issuer's public keys), so no network fetch is needed. */
  readonly jwks: { keys: JsonObject[] };
}

/**
 * Cognito-shaped tokens from any issuer with a known JWKS (the local token issuer). Applies the same claim checks
 * as the Cognito verifier: token_use must be `access` and client_id must match.
 */
export const createJwksAccessTokenVerifier = (options: JwksVerifierOptions): AccessTokenVerifier => {
  const verifier = JwtVerifier.create({
    issuer: options.issuer,
    audience: null,
    customJwtCheck: ({ payload }) => {
      if (payload.token_use !== 'access') throw new Error('token_use must be access');
      if (payload.client_id !== options.clientId) throw new Error('client_id mismatch');
    },
  });
  verifier.cacheJwks(options.jwks as unknown as Parameters<typeof verifier.cacheJwks>[0]);
  return { verify: async (token) => claimsFromPayload((await verifier.verify(token)) as unknown as JsonObject) };
};

/** Rejects every volunteer token (401): for deployments or tests without volunteer sessions. */
export const rejectingVolunteerVerifier: VolunteerTokenVerifier = {
  verify: () => Promise.reject(new Error('volunteer sessions are not available yet (E3)')),
};

/** Test/dev stub: accepts exactly the tokens it was given. */
export const staticVolunteerVerifier = (tokens: Record<string, VolunteerSessionClaims>): VolunteerTokenVerifier => ({
  verify: (token) => {
    const claims = Object.prototype.hasOwnProperty.call(tokens, token) ? tokens[token] : undefined;
    return claims ? Promise.resolve(claims) : Promise.reject(new Error('unknown volunteer token'));
  },
});
