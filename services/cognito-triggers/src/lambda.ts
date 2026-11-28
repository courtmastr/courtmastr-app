// AWS Lambda entry points, one per trigger (E1 Terraform attaches them to the user pool). Dependencies are built once
// per warm container.
import {
  beginInvocation,
  connectDynamo,
  createLogger,
  createRepositories,
  systemClock,
  Table,
  ulidSource,
  CognitoIdentityDirectory,
} from '@courtmastr/services-api';
import type { PostConfirmationEvent, PreSignUpEvent, PreTokenGenerationV2Event, UserMigrationEvent } from './events';
import { RestFirebaseAuthVerifier } from './firebase-auth';
import { createMigrateUserHandler } from './migrate-user';
import { createPostConfirmationHandler } from './post-confirmation';
import { createPreSignUpHandler } from './pre-signup';
import { preTokenGeneration } from './pre-token-generation';

/** The Lambda context fields the triggers log (awsRequestId on every log line). */
interface InvocationContext {
  readonly awsRequestId?: string;
}

const required = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable ${name}`);
  return value;
};

let preSignUp: ReturnType<typeof createPreSignUpHandler> | undefined;
let postConfirmation: ReturnType<typeof createPostConfirmationHandler> | undefined;
let migrateUser: ReturnType<typeof createMigrateUserHandler> | undefined;

/** Pre Sign-up: links a federated sign-in to the existing native user with the same verified email. */
export const preSignUpHandler = (event: PreSignUpEvent, context?: InvocationContext): Promise<PreSignUpEvent> => {
  beginInvocation(context);
  preSignUp ??= createPreSignUpHandler({
    identity: new CognitoIdentityDirectory({ userPoolId: event.userPoolId, region: process.env.AWS_REGION }),
    logger: createLogger(),
  });
  return preSignUp(event);
};

export const postConfirmationHandler = (event: PostConfirmationEvent, context?: InvocationContext): Promise<PostConfirmationEvent> => {
  beginInvocation(context);
  postConfirmation ??= createPostConfirmationHandler({
    users: createRepositories(new Table(connectDynamo({ region: process.env.AWS_REGION }).client, required('TABLE_NAME'))).users,
    ids: ulidSource(systemClock),
    clock: systemClock,
    logger: createLogger(),
  });
  return postConfirmation(event);
};

export const migrateUserHandler = (event: UserMigrationEvent, context?: InvocationContext): Promise<UserMigrationEvent> => {
  beginInvocation(context);
  migrateUser ??= createMigrateUserHandler({ firebase: new RestFirebaseAuthVerifier(required('FIREBASE_WEB_API_KEY')), logger: createLogger() });
  return migrateUser(event);
};

/** Pre Token Generation (V2_0): custom:uid and the verified email in the access token. No I/O. */
export const preTokenGenerationHandler = async (event: PreTokenGenerationV2Event): Promise<PreTokenGenerationV2Event> => preTokenGeneration(event);
