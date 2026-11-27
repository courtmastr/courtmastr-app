// AWS Lambda entry point (API Gateway HTTP API, payload format 2.0). One function per tag in production (ADR-001
// 4.3); this generic entry serves any operation and is what the per-tag bundles wrap.
import { createApp, type App } from './app';
import { createCognitoAccessTokenVerifier } from './auth/verifiers';
import { connectDynamo } from './data/table';
import { createDeps } from './deps';
import type { ApiGatewayProxyEventV2, ApiGatewayProxyResultV2 } from './http/types';
import { CognitoIdentityDirectory } from './identity/cognito-directory';
import { githubBugReportForwarder, s3ObjectStore, streamSnapshotPublisher, workspaceConfigFromEnv } from './integrations';
import { beginInvocation } from './logging';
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
  const secrets = secretProviderFromEnv(process.env);
  const uploadBucket = process.env.UPLOAD_BUCKET;
  const bugReportRepository = process.env.GITHUB_BUG_REPORT_REPO;
  const deps = createDeps({
    client,
    tableName: required('TABLE_NAME'),
    accessTokens: createCognitoAccessTokenVerifier({ userPoolId: required('COGNITO_USER_POOL_ID'), clientId: required('COGNITO_CLIENT_ID') }),
    ipHashSalt: required('IP_HASH_SALT'),
    // PIN pepper and session key from SSM SecureString (VOLUNTEER_*_PARAM) or, failing that, the environment.
    secrets,
    identity: new CognitoIdentityDirectory({ userPoolId: required('COGNITO_USER_POOL_ID'), region: process.env.AWS_REGION }),
    // Uploads answer 503 and bug reports stay unforwarded when Terraform leaves these unset for a function.
    objects: uploadBucket ? s3ObjectStore({ bucket: uploadBucket, region: process.env.AWS_REGION }) : undefined,
    bugReportForwarder: bugReportRepository ? githubBugReportForwarder({ repository: bugReportRepository, secrets }) : null,
    // The projector rebuilds snapshot.json from the stream when publicSnapshot.version goes up on META.
    snapshots: streamSnapshotPublisher,
    config: workspaceConfigFromEnv(process.env),
  });
  return createApp(deps, routes);
};

export const handler = async (event: ApiGatewayProxyEventV2, context?: { readonly awsRequestId?: string }): Promise<ApiGatewayProxyResultV2> => {
  beginInvocation(context);
  app ??= coldStart();
  return app.handle(event);
};
