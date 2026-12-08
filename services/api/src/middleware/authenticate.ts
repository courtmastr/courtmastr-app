// Step 1 (ADR-001 4.4): build the principal from the bearer credential the operation's `security` allows.
// Cognito access tokens are verified with aws-jwt-verify (the verifier is injected: Cognito JWKS in AWS, the local
// issuer's JWKS in dev and tests). Volunteer tokens go to the injected volunteer verifier. Partner API keys (`cmk_...`)
// go to the partner key verifier, and only on operations whose `security` lists `partnerKey`. Missing or invalid -> 401.
import type { OperationAuthz } from '@courtmastr/api-schema';
import { PLATFORM_ADMIN_GROUP, type Principal } from '../auth/principal';
import type { AppDeps } from '../context';
import { ID_PATTERN } from '../data/keys';
import { errors } from '../http/problem';
import type { ApiRequest } from '../http/types';
import type { AppLogger } from '../logging';
import { InvalidPartnerKey, looksLikePartnerKey, PartnerKeyBlocked, partnerKeyBlockedError } from '../partner/credentials';
import { cacheKeys } from './membership-cache';

const SUB_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

export const bearerToken = (request: ApiRequest): string | null => {
  const header = request.headers.authorization;
  if (!header) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match ? match[1] : null;
};

export const authenticate = async (operation: OperationAuthz, request: ApiRequest, deps: AppDeps, logger: AppLogger): Promise<Principal> => {
  const alternatives = operation.security;
  if (alternatives.length === 0) return { kind: 'anonymous' };
  const allowsJwt = alternatives.some((schemes) => schemes.includes('cognitoJwt'));
  const allowsVolunteer = alternatives.some((schemes) => schemes.includes('volunteerSession'));

  const allowsPartner = alternatives.some((schemes) => schemes.includes('partnerKey'));

  const token = bearerToken(request);
  if (!token) throw errors.unauthorized();

  // A partner key is recognised by its prefix and never handed to another verifier. On an operation that does not
  // list `partnerKey` it is refused before any lookup (default deny).
  if (looksLikePartnerKey(token)) {
    if (!allowsPartner) throw errors.unauthorized('This operation does not accept this kind of credential.');
    try {
      const claims = await deps.partnerKeys.verify(token);
      return { kind: 'partner', credentialId: claims.credentialId, orgId: claims.orgId, scope: claims.scope };
    } catch (err) {
      // Only a bad key is a 401; a failed lookup stays a server error, so an outage never reads as "revoked".
      if (!(err instanceof InvalidPartnerKey)) throw err;
      // The reason is a fixed phrase from the verifier; the key itself is never logged.
      logger.info('partner key rejected', { reason: err.message });
      // A valid key of a suspended org, or of an org without the partner API in its plan: 403 with the reason.
      if (err instanceof PartnerKeyBlocked) throw partnerKeyBlockedError(err.code);
      throw errors.unauthorized('The partner key is invalid or revoked.');
    }
  }

  if (allowsJwt && JWT_SHAPE.test(token)) {
    let claims;
    try {
      claims = await deps.accessTokens.verify(token);
    } catch (err) {
      logger.info('access token rejected', { reason: (err as Error).message });
      throw errors.unauthorized('The access token is invalid or expired.');
    }
    // Claims become key parts; anything outside the ID alphabet is treated as an invalid credential.
    if (!SUB_PATTERN.test(claims.sub) || (claims.uid !== undefined && !ID_PATTERN.test(claims.uid))) {
      throw errors.unauthorized('The access token has malformed identity claims.');
    }
    const userId =
      claims.uid ??
      (await deps.membershipCache.get(cacheKeys.userIdForSub(claims.sub), () => deps.repos.users.userIdForSub(claims.sub), {
        cacheNull: false,
      }));
    return {
      kind: 'user',
      sub: claims.sub,
      userId,
      groups: claims.groups,
      isPlatformAdmin: claims.groups.includes(PLATFORM_ADMIN_GROUP),
      email: claims.email,
    };
  }

  if (allowsVolunteer && !JWT_SHAPE.test(token)) {
    try {
      const claims = await deps.volunteerTokens.verify(token);
      return { kind: 'volunteer', ...claims };
    } catch (err) {
      logger.info('volunteer token rejected', { reason: (err as Error).message });
      throw errors.unauthorized('The volunteer session is invalid or expired.');
    }
  }
  throw errors.unauthorized('This operation does not accept this kind of credential.');
};
