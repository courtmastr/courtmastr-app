// AWS Lambda entry point of the volunteer/kiosk REQUEST authorizer (see request-authorizer.ts).
import { createCognitoAccessTokenVerifier } from '../auth/verifiers';
import { connectDynamo } from '../data/table';
import { createDeps } from '../deps';
import { beginInvocation } from '../logging';
import { secretProviderFromEnv } from '../secrets';
import { createRequestAuthorizer, type HttpApiAuthorizerEvent } from './request-authorizer';

const required = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable ${name}`);
  return value;
};

let authorize: ReturnType<typeof createRequestAuthorizer> | undefined;

export const handler = async (
  event: HttpApiAuthorizerEvent,
  context?: { readonly awsRequestId?: string },
): Promise<{ isAuthorized: boolean; context?: Record<string, string | number | boolean> }> => {
  // correlationId: the API Gateway request id, which the API function logs as requestId for the same request.
  beginInvocation(context, event.requestContext?.requestId);
  authorize ??= createRequestAuthorizer(
    createDeps({
      client: connectDynamo({ region: process.env.AWS_REGION }).client,
      tableName: required('TABLE_NAME'),
      accessTokens: createCognitoAccessTokenVerifier({ userPoolId: required('COGNITO_USER_POOL_ID'), clientId: required('COGNITO_CLIENT_ID') }),
      ipHashSalt: required('IP_HASH_SALT'),
      secrets: secretProviderFromEnv(process.env),
    }),
  );
  return authorize(event);
};
