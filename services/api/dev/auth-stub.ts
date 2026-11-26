// Local token issuer (ADR-001 4.7 "Auth stub"). It holds an in-memory RS256 key pair, publishes the JWKS and
// issues Cognito-shaped access tokens (sub, cognito:groups, token_use=access, client_id, iss) for any persona.
// The API verifies them with aws-jwt-verify exactly as it verifies Cognito tokens. Dev and tests only.
import { createSign, generateKeyPairSync, randomUUID, type KeyObject } from 'node:crypto';
import type { JsonObject } from 'aws-jwt-verify/safe-json-parse';
import { createJwksAccessTokenVerifier, type AccessTokenVerifier } from '../src/auth/verifiers';

export const LOCAL_CLIENT_ID = 'courtmastr-local';

export interface TokenRequest {
  readonly sub: string;
  readonly groups?: readonly string[];
  readonly email?: string;
  /** Internal user id claim (`custom:uid`), as the Pre Token Generation trigger adds it in AWS. */
  readonly uid?: string;
  readonly expiresInSeconds?: number;
}

export interface LocalTokenIssuer {
  readonly issuer: string;
  readonly jwks: { keys: JsonObject[] };
  issue(request: TokenRequest): string;
  verifier(): AccessTokenVerifier;
}

const base64url = (value: string | Buffer): string => Buffer.from(value).toString('base64url');

export const createLocalTokenIssuer = (issuer: string, options: { now?: () => number } = {}): LocalTokenIssuer => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const kid = randomUUID();
  const jwk = { ...(publicKey as KeyObject).export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' } as JsonObject;
  const jwks = { keys: [jwk] };
  const now = options.now ?? (() => Date.now());

  const issue = (request: TokenRequest): string => {
    const iat = Math.floor(now() / 1000);
    const payload: Record<string, unknown> = {
      sub: request.sub,
      iss: issuer,
      client_id: LOCAL_CLIENT_ID,
      token_use: 'access',
      scope: 'aws.cognito.signin.user.admin',
      'cognito:groups': [...(request.groups ?? [])],
      email: request.email ?? `${request.sub}@example.test`,
      iat,
      exp: iat + (request.expiresInSeconds ?? 3600),
      jti: randomUUID(),
    };
    if (request.uid) payload['custom:uid'] = request.uid;
    const signingInput = `${base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid }))}.${base64url(JSON.stringify(payload))}`;
    const signature = createSign('RSA-SHA256').update(signingInput).sign(privateKey);
    return `${signingInput}.${base64url(signature)}`;
  };

  return {
    issuer,
    jwks,
    issue,
    verifier: () => createJwksAccessTokenVerifier({ issuer, clientId: LOCAL_CLIENT_ID, jwks }),
  };
};
