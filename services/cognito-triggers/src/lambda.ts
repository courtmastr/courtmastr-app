// AWS Lambda entry points, one per trigger (E1 Terraform attaches them to the user pool). Dependencies are built once
// per warm container.
import {
  connectDynamo,
  createLogger,
  createRepositories,
  systemClock,
  Table,
  ulidSource,
  unavailableIdentityDirectory,
} from '@courtmastr/services-api';
import type { PostConfirmationEvent, PreSignUpEvent, UserMigrationEvent } from './events';
import { RestFirebaseAuthVerifier } from './firebase-auth';
import { createMigrateUserHandler } from './migrate-user';
import { createPostConfirmationHandler } from './post-confirmation';
import { createPreSignUpHandler } from './pre-signup';

const required = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable ${name}`);
  return value;
};

let preSignUp: ReturnType<typeof createPreSignUpHandler> | undefined;
let postConfirmation: ReturnType<typeof createPostConfirmationHandler> | undefined;
let migrateUser: ReturnType<typeof createMigrateUserHandler> | undefined;

/** Pre Sign-up. Gap: without the Cognito directory client (not yet approved) it links nothing and lets sign-up proceed. */
export const preSignUpHandler = (event: PreSignUpEvent): Promise<PreSignUpEvent> => {
  preSignUp ??= createPreSignUpHandler({ identity: unavailableIdentityDirectory, logger: createLogger() });
  return preSignUp(event);
};

export const postConfirmationHandler = (event: PostConfirmationEvent): Promise<PostConfirmationEvent> => {
  postConfirmation ??= createPostConfirmationHandler({
    users: createRepositories(new Table(connectDynamo({ region: process.env.AWS_REGION }).client, required('TABLE_NAME'))).users,
    ids: ulidSource(systemClock),
    clock: systemClock,
    logger: createLogger(),
  });
  return postConfirmation(event);
};

export const migrateUserHandler = (event: UserMigrationEvent): Promise<UserMigrationEvent> => {
  migrateUser ??= createMigrateUserHandler({ firebase: new RestFirebaseAuthVerifier(required('FIREBASE_WEB_API_KEY')), logger: createLogger() });
  return migrateUser(event);
};
