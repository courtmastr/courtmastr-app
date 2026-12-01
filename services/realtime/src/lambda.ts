// AWS Lambda entries: the WebSocket API routes ($connect, $disconnect, $default for client messages) and the
// DynamoDB Streams broadcaster (NEW_AND_OLD_IMAGES, batching window 0 s, event filter on BROADCAST_TYPES). The
// stream mapping must set FunctionResponseTypes [ReportBatchItemFailures], bisect-on-error, 3 retries and the SQS
// on-failure destination (ADR-001 4.5); a poison change is reported, not thrown (CP-128). The push consumer
// (pushHandler) is a third stream entry: Notification, Device, MatchState and Category changes to SNS mobile push.
import { batchItemFailures, changesOf, type DynamoStreamEvent, type ProjectionIndex, type StreamBatchResponse } from '@courtmastr/services-projector';
import {
  connectDynamo,
  createCognitoAccessTokenVerifier,
  createDeps,
  beginInvocation,
  createLogger,
  LiveAccessCache,
  liveTicketConfigFromEnv,
  secretProviderFromEnv,
  type AppDeps,
} from '@courtmastr/services-api';
import { ConnectionRejected } from './auth';
import { Broadcaster, PUBLIC_FANOUT_CAP } from './broadcaster';
import { ConnectionStore } from './connections';
import { RealtimeGateway } from './gateway';
import { ApiGatewayPoster, POST_MAX_SOCKETS } from './post';
import { PushConsumer } from './push';
import { pushApplicationsFromEnv, SnsPushSender } from './sns';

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

/** Live access per tournament (60 s), shared by warm gateway and broadcaster invocations. */
let accessCache: LiveAccessCache | undefined;

export const websocketHandler = async (event: WebSocketEvent, context?: InvocationContext): Promise<{ statusCode: number; body?: string }> => {
  beginInvocation(context, event.requestContext.requestId);
  runtime ??= coldStart();
  accessCache ??= new LiveAccessCache(runtime.deps);
  const gateway = new RealtimeGateway({
    ...runtime,
    accessCache,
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

/** Shared by warm broadcaster invocations: projection indexes (30 s). */
const indexCache = new Map<string, { index: ProjectionIndex; loadedAtMs: number }>();
const venueUseCache = new Map<string, { tournamentIds: string[]; loadedAtMs: number }>();

export const streamHandler = async (event: DynamoStreamEvent, context?: InvocationContext): Promise<StreamBatchResponse> => {
  beginInvocation(context);
  if (!runtime) {
    runtime = coldStart();
    // Not awaited: the handshakes run while the batch's events are built, so the first fan-out finds open sockets.
    void runtime.poster.warm(POST_MAX_SOCKETS);
  }
  accessCache ??= new LiveAccessCache(runtime.deps);
  const cap = Number(process.env.PUBLIC_FANOUT_CAP);
  const { failed } = await new Broadcaster({
    ...runtime,
    logger: runtime.deps.logger,
    indexCache,
    venueUseCache,
    accessCache,
    publicFanoutCap: Number.isInteger(cap) && cap > 0 ? cap : PUBLIC_FANOUT_CAP,
  }).handle(changesOf(event));
  return batchItemFailures(failed);
};

let pushRuntime: { deps: AppDeps; sender: SnsPushSender } | undefined;

export const pushHandler = async (event: DynamoStreamEvent, context?: InvocationContext): Promise<StreamBatchResponse> => {
  beginInvocation(context);
  pushRuntime ??= {
    deps: createDeps({
      client: connectDynamo({ region: process.env.AWS_REGION }).client,
      tableName: required('TABLE_NAME'),
      // The push consumer never authenticates a caller.
      accessTokens: { verify: () => Promise.reject(new Error('The push consumer verifies no tokens')) },
      logger: createLogger({ serviceName: 'courtmastr-push' }),
    }),
    sender: new SnsPushSender(pushApplicationsFromEnv(process.env), undefined, process.env.AWS_REGION),
  };
  const { failed } = await new PushConsumer({ deps: pushRuntime.deps, sender: pushRuntime.sender, logger: pushRuntime.deps.logger }).handle(changesOf(event));
  return batchItemFailures(failed);
};
