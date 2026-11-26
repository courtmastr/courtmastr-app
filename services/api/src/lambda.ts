// AWS Lambda entry point (API Gateway HTTP API, payload format 2.0). One function per tag in production (ADR-001
// 4.3); this generic entry serves any operation and is what the per-tag bundles wrap.
import { createApp, type App } from './app';
import { createCognitoAccessTokenVerifier } from './auth/verifiers';
import { connectDynamo } from './data/table';
import { createDeps } from './deps';
import type { ApiGatewayProxyEventV2, ApiGatewayProxyResultV2 } from './http/types';
import { unavailableIdentityDirectory } from './identity/directory';
import { LOCAL_WORKSPACE_CONFIG, liveTicketConfigFromEnv } from './integrations';
import { routes } from './routes.gen';
import { secretProviderFromEnv } from './secrets';

const required = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable ${name}`);
  return value;
};

let app: App | undefined;

const coldStart = (): App => {
  const { client } = connectDynamo({ region: process.env.AWS_REGION });
  const deps = createDeps({
    client,
    tableName: required('TABLE_NAME'),
    accessTokens: createCognitoAccessTokenVerifier({ userPoolId: required('COGNITO_USER_POOL_ID'), clientId: required('COGNITO_CLIENT_ID') }),
    ipHashSalt: required('IP_HASH_SALT'),
    // PIN pepper and session key from SSM SecureString (VOLUNTEER_*_PARAM) or, failing that, the environment.
    secrets: secretProviderFromEnv(process.env),
    // The Cognito directory client is not an approved dependency yet (src/identity/directory.ts): directory-backed
    // operations answer 503 / EMAIL_LOOKUP_UNAVAILABLE in AWS until it is.
    identity: unavailableIdentityDirectory,
    config: { ...LOCAL_WORKSPACE_CONFIG, ...liveTicketConfigFromEnv(process.env) },
  });
  return createApp(deps, routes);
};

export const handler = async (event: ApiGatewayProxyEventV2): Promise<ApiGatewayProxyResultV2> => {
  app ??= coldStart();
  return app.handle(event);
};
