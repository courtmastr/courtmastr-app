// AWS Lambda entries: the WebSocket API routes ($connect, $disconnect, $default for client messages) and the
// DynamoDB Streams broadcaster (NEW_AND_OLD_IMAGES, batching window 1 s, event filter on BROADCAST_TYPES). The
// stream mapping must set FunctionResponseTypes [ReportBatchItemFailures], bisect-on-error, 3 retries and the SQS
// on-failure destination (ADR-001 4.5); a poison change is reported, not thrown (CP-128).
import { batchItemFailures, changesOf, type DynamoStreamEvent, type StreamBatchResponse } from '@courtmastr/services-projector';
import {
  connectDynamo,
  createCognitoAccessTokenVerifier,
  createDeps,
  beginInvocation,
  createLogger,
  liveTicketConfigFromEnv,
  secretProviderFromEnv,
  type AppDeps,
} from '@courtmastr/services-api';
import { ConnectionRejected } from './auth';
import { Broadcaster } from './broadcaster';
import { ConnectionStore } from './connections';
import { RealtimeGateway } from './gateway';
import { ApiGatewayPoster } from './post';

/** The parts of an API Gateway WebSocket event the routes read. */
export interface WebSocketEvent {
  readonly requestContext: { readonly routeKey: string; readonly connectionId: string; readonly requestId?: string };
  readonly queryStringParameters?: Record<string, string | undefined> | null;
  readonly body?: string | null;
}

const required = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable ${name}`);
  return value;
};

let runtime: { deps: AppDeps; store: ConnectionStore; poster: ApiGatewayPoster } | undefined;

const coldStart = (): NonNullable<typeof runtime> => {
  const deps = createDeps({
    client: connectDynamo({ region: process.env.AWS_REGION }).client,
    tableName: required('TABLE_NAME'),
    accessTokens: createCognitoAccessTokenVerifier({ userPoolId: required('COGNITO_USER_POOL_ID'), clientId: required('COGNITO_CLIENT_ID') }),
    secrets: secretProviderFromEnv(process.env),
    logger: createLogger({ serviceName: 'courtmastr-realtime' }),
  });
  return { deps, store: new ConnectionStore(deps.table), poster: new ApiGatewayPoster(required('WS_MANAGEMENT_ENDPOINT')) };
};

/** The Lambda context fields the entries log (awsRequestId on every log line). */
export interface InvocationContext {
  readonly awsRequestId?: string;
}

export const websocketHandler = async (event: WebSocketEvent, context?: InvocationContext): Promise<{ statusCode: number; body?: string }> => {
  beginInvocation(context, event.requestContext.requestId);
  runtime ??= coldStart();
  const gateway = new RealtimeGateway({
    ...runtime,
    publicWsEnabled: liveTicketConfigFromEnv(process.env).publicWsEnabled,
    apiBaseUrl: process.env.API_BASE_URL ?? 'https://api.courtmastr.app/v1',
    publicBaseUrl: process.env.PUBLIC_BASE_URL ?? 'https://api.courtmastr.app/v1/public',
  });
  const { routeKey, connectionId } = event.requestContext;
  if (routeKey === '$connect') {
    try {
      await gateway.connect(connectionId, event.queryStringParameters?.token ?? undefined);
      return { statusCode: 200 };
    } catch (err) {
      // API Gateway cannot send a close code on a refused $connect; the HTTP status carries it (401 / 429).
      if (err instanceof ConnectionRejected) return { statusCode: err.closeCode === 4429 ? 429 : err.closeCode === 4403 ? 403 : 401, body: err.message };
      throw err;
    }
  }
  if (routeKey === '$disconnect') {
    await gateway.disconnect(connectionId);
    return { statusCode: 200 };
  }
  await gateway.message(connectionId, event.body ?? '');
  return { statusCode: 200 };
};

export const streamHandler = async (event: DynamoStreamEvent, context?: InvocationContext): Promise<StreamBatchResponse> => {
  beginInvocation(context);
  runtime ??= coldStart();
  const { failed } = await new Broadcaster({ ...runtime, logger: runtime.deps.logger }).handle(changesOf(event));
  return batchItemFailures(failed);
};
