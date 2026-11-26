// AWS Lambda entry point (API Gateway HTTP API, payload format 2.0). One function per tag in production (ADR-001
// 4.3); this generic entry serves any operation and is what the per-tag bundles wrap.
import { createApp, type App } from './app';
import { createCognitoAccessTokenVerifier } from './auth/verifiers';
import { connectDynamo } from './data/table';
import { createDeps } from './deps';
import type { ApiGatewayProxyEventV2, ApiGatewayProxyResultV2 } from './http/types';
import { routes } from './routes.gen';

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
  });
  return createApp(deps, routes);
};

export const handler = async (event: ApiGatewayProxyEventV2): Promise<ApiGatewayProxyResultV2> => {
  app ??= coldStart();
  return app.handle(event);
};
