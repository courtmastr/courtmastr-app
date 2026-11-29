// Pre Sign-up trigger: links a first Google sign-in to the existing native user with the same verified email (O17),
// so one person keeps one CourtMastr account (and one custom:uid) across password and Google sign-in.
//
// Links only when all of these hold, and otherwise lets Cognito create a separate federated user:
//   - the trigger is PreSignUp_ExternalProvider and the username is `Google_<id>`;
//   - Google reports the email as verified;
//   - exactly one enabled directory user has that email, it has a verified email and is not already a Google user.
// It never grants groups or memberships. Native sign-ups pass through unchanged.
//
// Cognito behaviour to know: after AdminLinkProviderForUser in this trigger, Cognito still tries to create the
// `Google_<id>` user for this one attempt and the first sign-in fails; the next sign-in lands on the linked native
// user. The hosted UI retries, the SPA shows "sign in again" (E1 Terraform / E4 client work).
import { IdentityDirectoryUnavailable, normalizeEmail, type AppLogger, type IdentityDirectory } from '@courtmastr/services-api';
import { isTrue, type PreSignUpEvent } from './events';

export const GOOGLE_PROVIDER = 'Google';

export interface PreSignUpDeps {
  readonly identity: IdentityDirectory;
  readonly logger: AppLogger;
}

export type LinkOutcome = 'not_external' | 'unverified_email' | 'no_match' | 'ambiguous' | 'linked' | 'directory_unavailable';

/** The decision, separate from the handler so tests can assert why a sign-up was or was not linked. */
export const linkExternalUser = async (event: PreSignUpEvent, deps: PreSignUpDeps): Promise<LinkOutcome> => {
  if (event.triggerSource !== 'PreSignUp_ExternalProvider') return 'not_external';
  const separator = event.userName.indexOf('_');
  const providerName = separator > 0 ? event.userName.slice(0, separator) : '';
  const providerUserId = separator > 0 ? event.userName.slice(separator + 1) : '';
  // The pool's usernames are case-insensitive, so Cognito sends the prefix in lower case (`google_<id>`).
  if (providerName.toLowerCase() !== GOOGLE_PROVIDER.toLowerCase() || !providerUserId) return 'not_external';

  const email = event.request.userAttributes.email;
  if (!email || !isTrue(event.request.userAttributes.email_verified)) return 'unverified_email';

  let candidates;
  try {
    candidates = (await deps.identity.findByEmail(normalizeEmail(email))).filter(
      (u) => u.enabled && u.emailVerified && u.username.toLowerCase() !== event.userName.toLowerCase() && !u.providers.includes(GOOGLE_PROVIDER) && !u.username.toLowerCase().startsWith(`${GOOGLE_PROVIDER.toLowerCase()}_`),
    );
  } catch (err) {
    // Without a directory client (AWS until the Cognito SDK is approved) sign-up must not be blocked: the user gets a
    // separate federated account, which email lookups then report as ambiguous.
    if (err instanceof IdentityDirectoryUnavailable) return 'directory_unavailable';
    throw err;
  }
  if (candidates.length === 0) return 'no_match';
  if (candidates.length > 1) return 'ambiguous';
  await deps.identity.linkProvider({ destinationUsername: candidates[0].username, providerName: GOOGLE_PROVIDER, providerUserId });
  return 'linked';
};

export const createPreSignUpHandler =
  (deps: PreSignUpDeps) =>
  async (event: PreSignUpEvent): Promise<PreSignUpEvent> => {
    const outcome = await linkExternalUser(event, deps);
    deps.logger.info('pre-signup', { triggerSource: event.triggerSource, outcome });
    return event;
  };
