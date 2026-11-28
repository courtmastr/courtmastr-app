// Migrate User trigger (O16): the first Cognito sign-in of a user who only exists in Firebase Auth. Cognito calls it
// when the username is unknown; a verified Firebase password creates the Cognito user with the same email and the
// immutable `custom:uid` = Firebase uid, so the user keeps their CourtMastr identity. No groups or roles are carried
// over: platform admins are re-granted with setUserPlatformRole (SEC-01).
//
// - UserMigration_Authentication: verifies the password; CONFIRMED with the message suppressed.
// - UserMigration_ForgotPassword: needs an email lookup, which the REST verifier cannot do (no admin credentials), so
//   such users must sign in once with their old password first (or an admin resets them after the bulk ETL).
// - A wrong password, an unknown or disabled account, or a missing email all fail with the same error, which Cognito
//   reports to the client as NotAuthorizedException / UserNotFoundException.
import { normalizeEmail, type AppLogger } from '@courtmastr/services-api';
import type { UserMigrationEvent } from './events';
import { FirebaseLookupUnsupported, type FirebaseAccount, type FirebaseAuthVerifier } from './firebase-auth';

export interface MigrateUserDeps {
  readonly firebase: FirebaseAuthVerifier;
  readonly logger: AppLogger;
}

export class MigrationRejected extends Error {
  constructor() {
    // The message reaches the client through Cognito: it must not reveal which check failed.
    super('Incorrect username or password.');
    this.name = 'MigrationRejected';
  }
}

const migratedAttributes = (account: FirebaseAccount): Record<string, string> => ({
  email: account.email,
  // Firebase password users without a verified email are confirmed by Cognito's verification flow, not trusted here.
  email_verified: account.emailVerified ? 'true' : 'false',
  'custom:uid': account.uid,
  ...(account.displayName ? { name: account.displayName } : {}),
});

export const createMigrateUserHandler =
  (deps: MigrateUserDeps) =>
  async (event: UserMigrationEvent): Promise<UserMigrationEvent> => {
    const email = normalizeEmail(event.userName);
    if (!email.includes('@')) throw new MigrationRejected();

    let account: FirebaseAccount | null;
    if (event.triggerSource === 'UserMigration_Authentication') {
      const password = event.request.password;
      if (!password) throw new MigrationRejected();
      account = await deps.firebase.verifyPassword(email, password);
    } else {
      try {
        account = await deps.firebase.lookupByEmail(email);
      } catch (err) {
        if (err instanceof FirebaseLookupUnsupported) {
          deps.logger.warn('migrate-user: forgot-password migration unavailable', { triggerSource: event.triggerSource });
          throw new MigrationRejected();
        }
        throw err;
      }
    }
    if (!account || account.disabled || account.email !== email) {
      deps.logger.info('migrate-user rejected', { triggerSource: event.triggerSource });
      throw new MigrationRejected();
    }

    event.response.userAttributes = migratedAttributes(account);
    if (event.triggerSource === 'UserMigration_Authentication') {
      event.response.finalUserStatus = 'CONFIRMED';
      event.response.messageAction = 'SUPPRESS';
    } else {
      // Cognito sets RESET_REQUIRED itself and sends the reset code by email.
      event.response.desiredDeliveryMediums = ['EMAIL'];
    }
    deps.logger.info('migrate-user migrated', { triggerSource: event.triggerSource });
    return event;
  };
