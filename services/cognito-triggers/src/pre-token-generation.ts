// Pre Token Generation trigger (event version 2, V2_0): adds the claims the API reads from the access token
// (services/api/src/auth/verifiers.ts claimsFromPayload):
//   - `custom:uid`, the immutable internal user id (DDB section 1), when the user has one;
//   - `email`, but only when Cognito reports `email_verified = true`. An unverified address is never put into a token,
//     so nothing downstream can mistake a typed-in email for a proven one.
// Groups are left to Cognito (`cognito:groups`); the trigger never adds, overrides or suppresses them (SEC-01).
import { isTrue, type PreTokenGenerationV2Event } from './events';

export type AccessTokenClaims = Record<string, string>;

/** The claims to add to the access token for these user attributes. */
export const accessTokenClaims = (attributes: PreTokenGenerationV2Event['request']['userAttributes']): AccessTokenClaims => {
  const claims: AccessTokenClaims = {};
  const uid = attributes['custom:uid'];
  if (uid) claims['custom:uid'] = uid;
  const email = attributes.email;
  if (email && isTrue(attributes.email_verified)) claims.email = email;
  return claims;
};

export const preTokenGeneration = (event: PreTokenGenerationV2Event): PreTokenGenerationV2Event => {
  const claims = accessTokenClaims(event.request.userAttributes);
  event.response = {
    claimsAndScopeOverrideDetails: {
      // `email` is suppressed when unverified, in case an earlier trigger version or a future default added it.
      accessTokenGeneration: { claimsToAddOrOverride: claims, claimsToSuppress: claims.email ? [] : ['email'] },
    },
  };
  return event;
};
