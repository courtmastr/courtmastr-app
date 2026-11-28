// Post Confirmation trigger: writes the CognitoLink, User and UserContact items for a newly confirmed user, so the
// first API call already finds a profile. It never writes a role, a group or a membership (SEC-01): platform authority
// is only the Cognito `admin` group, which only setUserPlatformRole changes.
//
// - userId is the immutable `custom:uid` (migrated users keep their Firebase uid) or a new ULID.
// - A migrated user whose profile the ETL already wrote gets only the link (ensureLink).
// - Idempotent: Cognito retries a trigger on timeout, so an existing link to the same user is success.
// - PostConfirmation_ConfirmForgotPassword is a no-op.
import { ApiError, normalizeEmail, type AppLogger, type IdSource, type Clock, type UserRepository } from '@courtmastr/services-api';
import type { PostConfirmationEvent, UserAttributes } from './events';

export interface PostConfirmationDeps {
  readonly users: UserRepository;
  readonly ids: IdSource;
  readonly clock: Clock;
  readonly logger: AppLogger;
}

export type ProfileOutcome = 'skipped' | 'created' | 'linked' | 'already_linked';

const MAX_DISPLAY_NAME = 80;

export const displayNameFrom = (attributes: UserAttributes, email: string): string => {
  const full = attributes.name?.trim() || [attributes.given_name, attributes.family_name].filter(Boolean).join(' ').trim();
  const name = full || email.split('@')[0] || 'Player';
  return name.slice(0, MAX_DISPLAY_NAME);
};

export const ensureProfile = async (event: PostConfirmationEvent, deps: PostConfirmationDeps): Promise<ProfileOutcome> => {
  if (event.triggerSource !== 'PostConfirmation_ConfirmSignUp') return 'skipped';
  const attributes = event.request.userAttributes;
  const sub = attributes.sub;
  const rawEmail = attributes.email;
  if (!sub || !rawEmail) throw new Error('Post Confirmation event without sub or email');
  const email = normalizeEmail(rawEmail);
  const now = deps.clock.now().toISOString();

  const linked = await deps.users.userIdForSub(sub);
  if (linked) return 'already_linked';

  const uid = attributes['custom:uid'];
  if (uid && (await deps.users.exists(uid))) {
    await deps.users.ensureLink(sub, uid, now);
    return 'linked';
  }
  const userId = uid ?? deps.ids.next();
  try {
    await deps.users.createProfile({ sub, userId, email, displayName: displayNameFrom(attributes, email), now });
  } catch (err) {
    // A concurrent retry created the same profile first.
    if (err instanceof ApiError && err.code === 'PROFILE_EXISTS' && (await deps.users.userIdForSub(sub)) === userId) return 'already_linked';
    throw err;
  }
  return 'created';
};

export const createPostConfirmationHandler =
  (deps: PostConfirmationDeps) =>
  async (event: PostConfirmationEvent): Promise<PostConfirmationEvent> => {
    const outcome = await ensureProfile(event, deps);
    deps.logger.info('post-confirmation', { triggerSource: event.triggerSource, outcome });
    return event;
  };
