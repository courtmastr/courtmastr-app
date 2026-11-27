// Local HTTP shim (ADR-001 4.7). Maps each request to an operation through the spec paths (authz.gen.ts), turns it
// into an API Gateway HTTP API v2 event and runs the same app (middleware + handlers) in-process.
// Also serves the local token issuer: POST /__dev/token {sub, groups?, email?, uid?} and GET /__dev/jwks.json.
// With realtime on (E7) it also stands in for CloudFront + S3 (the read-model operations are served from the
// projector's local directory at the same paths), for the WebSocket API (/ws) and for DynamoDB Streams (the pump).
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OPERATIONS, READ_MODEL_ROUTES, type OperationAuthz, type OperationId, type RateLimit, type ReadModelOperationId } from '@courtmastr/api-schema';
import type { FakeDocumentClient } from '@courtmastr/ddb-local-fake';
import { FileSystemPublicStore, objectKeyFor, Projector } from '@courtmastr/services-projector';
import { Broadcaster, ConnectionStore, PushConsumer, RealtimeGateway, RecordingPushSender } from '@courtmastr/services-realtime';
import { createApp, type App } from '../src/app';
import type { AppDeps } from '../src/context';
import { connectDynamo, ensureTable, type DocumentSender } from '../src/data/table';
import { createDeps } from '../src/deps';
import { systemClock } from '../src/ids';
import { LOCAL_WORKSPACE_CONFIG, MemoryObjectStore, RecordingBugReportForwarder, RecordingSnapshotPublisher, type WorkspaceConfig } from '../src/integrations';
import type { ApiGatewayProxyEventV2 } from '../src/http/types';
import type { AppLogger } from '../src/logging';
import { InMemoryIdentityDirectory } from '../src/identity/directory';
import { routes } from '../src/routes.gen';
import { LOCAL_DEV_SECRETS, envSecretProvider, staticSecretProvider, type SecretProvider } from '../src/secrets';
import type { ScryptCost } from '../src/volunteer/pin';
import { createLocalTokenIssuer, type LocalTokenIssuer } from './auth-stub';
import { StreamPump } from './stream-pump';
import { LocalWebSocketServer } from './ws-server';

export const DEFAULT_PORT = 3010;
const BASE_PATH = '/v1';
const MAX_BODY_BYTES = 1024 * 1024;

interface CompiledRoute {
  readonly operationId: OperationId;
  readonly method: string;
  readonly template: string;
  readonly pattern: RegExp;
  readonly params: readonly string[];
  readonly literalSegments: number;
}

const compileRoutes = (): CompiledRoute[] => {
  const operations = OPERATIONS as Record<OperationId, OperationAuthz>;
  return (Object.keys(operations) as OperationId[])
    .map((operationId) => {
      const { method, path } = operations[operationId];
      const params: string[] = [];
      const segments = path.split('/').filter(Boolean);
      const source = segments
        .map((segment) => {
          const param = /^\{([A-Za-z0-9_]+)\}$/.exec(segment);
          if (param) {
            params.push(param[1]);
            return '([^/]+)';
          }
          return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        })
        .join('/');
      return {
        operationId,
        method,
        template: path,
        pattern: new RegExp(`^/${source}/?$`),
        params,
        literalSegments: segments.length - params.length,
      };
    })
    // Literal segments win over parameters (e.g. /matches/consistency-check over /matches/{matchId}).
    .sort((a, b) => b.literalSegments - a.literalSegments);
};

const ROUTES = compileRoutes();

export interface RouteMatch {
  readonly route: CompiledRoute;
  readonly pathParameters: Record<string, string>;
}

/** Finds the operation for a method + path (without the /v1 stage prefix). `methodMismatch` when only the path matches. */
export const matchRoute = (method: string, path: string): RouteMatch | 'not-found' | 'method-not-allowed' => {
  let pathMatched = false;
  for (const route of ROUTES) {
    const m = route.pattern.exec(path);
    if (!m) continue;
    pathMatched = true;
    if (route.method !== method) continue;
    const pathParameters: Record<string, string> = {};
    try {
      route.params.forEach((name, i) => {
        pathParameters[name] = decodeURIComponent(m[i + 1]);
      });
    } catch {
      return 'not-found';
    }
    return { route, pathParameters };
  }
  return pathMatched ? 'method-not-allowed' : 'not-found';
};

const readBody = (req: IncomingMessage): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });

const sendJson = (res: ServerResponse, status: number, body: unknown, contentType = 'application/json'): void => {
  res.writeHead(status, { 'content-type': contentType });
  res.end(JSON.stringify(body));
};

const problem = (res: ServerResponse, status: number, code: string, title: string): void =>
  sendJson(res, status, { type: `https://api.courtmastr.app/problems/${code.toLowerCase().replace(/_/g, '-')}`, title, status, code }, 'application/problem+json');

/** Builds the API Gateway HTTP API (payload 2.0) event, as the real gateway would for this route. */
export const toEvent = (req: IncomingMessage, url: URL, match: RouteMatch, body: Buffer): ApiGatewayProxyEventV2 => {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    headers[name.toLowerCase()] = Array.isArray(value) ? value.join(',') : value;
  }
  const query: Record<string, string> = {};
  for (const [name, value] of url.searchParams) query[name] = name in query ? `${query[name]},${value}` : value;
  const routeKey = `${match.route.method} ${match.route.template}`;
  const now = Date.now();
  return {
    version: '2.0',
    routeKey,
    rawPath: url.pathname,
    rawQueryString: url.search.replace(/^\?/, ''),
    headers,
    queryStringParameters: Object.keys(query).length > 0 ? query : undefined,
    pathParameters: Object.keys(match.pathParameters).length > 0 ? match.pathParameters : undefined,
    body: body.length > 0 ? body.toString('utf8') : undefined,
    isBase64Encoded: false,
    requestContext: {
      requestId: randomUUID(),
      routeKey,
      stage: 'v1',
      timeEpoch: now,
      time: new Date(now).toISOString(),
      http: {
        method: match.route.method,
        path: url.pathname,
        protocol: `HTTP/${req.httpVersion}`,
        sourceIp: req.socket.remoteAddress ?? '127.0.0.1',
        userAgent: req.headers['user-agent'],
      },
    },
  };
};

export interface DevServerOptions {
  readonly app: App;
  readonly issuer: LocalTokenIssuer;
  readonly logger?: AppLogger;
  /** Enables POST /__dev/orgs (org bootstrap for the seed until the org routes exist, E5). */
  readonly deps?: AppDeps;
  /** The local user directory: /__dev/token registers personas in it and takes their groups from it. */
  readonly identity?: InMemoryIdentityDirectory;
  /**
   * Tests only: take the source IP from X-Forwarded-For (first hop), so per-IP rate limits and PIN lockout buckets
   * can be exercised from one machine. Never enable it on a listener other people can reach.
   */
  readonly trustForwardedFor?: boolean;
  /** The in-memory uploads bucket: serves PUT /__dev/objects/<key>?exp=&sig= (presigned uploads) when given. */
  readonly objects?: MemoryObjectStore;
  /** The projector's local directory: serves the read-model operations from it, like CloudFront + S3. */
  readonly publicDir?: string;
}

const READ_MODELS = READ_MODEL_ROUTES as Record<string, (typeof READ_MODEL_ROUTES)[ReadModelOperationId]>;

/**
 * A read-model operation, as CloudFront would answer it: the object at its key (from the path and the selecting
 * query parameters only), the Cache-Control the projector stored with it, a strong ETag and 304 on If-None-Match.
 * A missing object is 404 (S3 behind OAC answers 403, which CloudFront maps to 404).
 */
const serveReadModel = async (res: ServerResponse, req: IncomingMessage, url: URL, match: RouteMatch, publicDir: string): Promise<void> => {
  const operationId = match.route.operationId as ReadModelOperationId;
  const params: Record<string, string | undefined> = { ...match.pathParameters };
  for (const name of READ_MODELS[operationId].query) params[name] = url.searchParams.get(name) ?? undefined;
  if (operationId === 'listPublicOrgTournaments') params.when ??= 'all';
  const key = objectKeyFor(operationId, params);
  if (!key) return problem(res, 404, 'NOT_FOUND', 'Not Found');
  return serveObject(res, req, publicDir, key);
};

/** One projector-written object with its stored Cache-Control, a strong ETag and 304 on If-None-Match. */
const serveObject = async (res: ServerResponse, req: IncomingMessage, publicDir: string, key: string): Promise<void> => {
  const store = new FileSystemPublicStore(publicDir);
  let body: Buffer;
  let meta: { cacheControl?: string; contentType?: string } = {};
  try {
    body = await readFile(store.pathOf(key));
    meta = JSON.parse(await readFile(`${store.pathOf(key)}.meta.json`, 'utf8').catch(() => '{}')) as typeof meta;
  } catch {
    return problem(res, 404, 'NOT_FOUND', 'Not Found');
  }
  const etag = `"${createHash('sha256').update(body).digest('base64url').slice(0, 27)}"`;
  const headers = { 'content-type': meta.contentType ?? 'application/json', 'cache-control': meta.cacheControl ?? 'no-cache', etag };
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers);
    return void res.end();
  }
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
};

/**
 * POST /__dev/orgs {id, name, slug, adminUserId}: writes an org and its first org admin membership directly.
 * Dev-only stand-in for createOrg/addOrgMember (E5); the seed needs an org before it can create tournaments.
 */
const bootstrapOrg = async (deps: AppDeps, raw: unknown): Promise<{ status: number; body: unknown }> => {
  const input = (raw ?? {}) as { id?: unknown; name?: unknown; slug?: unknown; adminUserId?: unknown };
  const idOk = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
  if (!idOk(input.id) || !idOk(input.adminUserId) || typeof input.name !== 'string' || typeof input.slug !== 'string' || !/^[a-z0-9-]{1,64}$/.test(input.slug)) {
    return { status: 400, body: { code: 'INVALID_ORG', title: 'Bad Request', status: 400 } };
  }
  const now = deps.clock.now().toISOString();
  if (!(await deps.repos.orgs.get(input.id))) {
    await deps.repos.orgs.create({ id: input.id, name: input.name, slug: input.slug, createdBy: input.adminUserId, now });
  }
  await deps.repos.memberships.putOrgMember({ orgId: input.id, userId: input.adminUserId, role: 'admin', addedBy: input.adminUserId, now });
  deps.membershipCache.clear();
  return { status: 201, body: { id: input.id, adminUserId: input.adminUserId } };
};

export const createRequestListener =
  (options: DevServerOptions) =>
  async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const method = (req.method ?? 'GET').toUpperCase();

      if (url.pathname === '/__dev/jwks.json' && method === 'GET') return sendJson(res, 200, options.issuer.jwks);
      if (url.pathname === '/__dev/token' && method === 'POST') {
        let parsed: { sub?: unknown; groups?: unknown; email?: unknown; uid?: unknown };
        try {
          parsed = JSON.parse((await readBody(req)).toString('utf8') || '{}') as typeof parsed;
        } catch {
          return problem(res, 400, 'MALFORMED_JSON', 'Bad Request');
        }
        if (typeof parsed.sub !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(parsed.sub)) return problem(res, 400, 'INVALID_SUB', 'Bad Request');
        const requestedGroups = Array.isArray(parsed.groups) ? parsed.groups.filter((g): g is string => typeof g === 'string') : undefined;
        const email = typeof parsed.email === 'string' ? parsed.email : undefined;
        const uid = typeof parsed.uid === 'string' ? parsed.uid : undefined;
        let groups = requestedGroups ?? [];
        if (options.identity) {
          // Like Cognito: the directory owns groups. A persona request that names groups (re)defines them; one that
          // omits them gets the directory's current groups (e.g. after PUT /users/{id}/platform-role).
          const known = await options.identity.getBySub(parsed.sub);
          if (known && !known.enabled) return problem(res, 403, 'USER_DISABLED', 'Forbidden');
          options.identity.upsert({ sub: parsed.sub, email: email ?? known?.email ?? `${parsed.sub}@example.test`, uid, groups: requestedGroups });
          groups = options.identity.tokenGroups(parsed.sub);
        }
        const token = options.issuer.issue({ sub: parsed.sub, groups, email, uid });
        return sendJson(res, 200, { accessToken: token, tokenType: 'Bearer', expiresIn: 3600 });
      }

      if (url.pathname.startsWith('/__dev/objects/') && method === 'PUT' && options.objects) {
        const key = url.pathname.slice('/__dev/objects/'.length).split('/').map(decodeURIComponent).join('/');
        let bytes: Buffer;
        try {
          bytes = await readBody(req);
        } catch {
          return problem(res, 413, 'PAYLOAD_TOO_LARGE', 'Payload Too Large');
        }
        const outcome = options.objects.acceptPut({
          key,
          exp: Number(url.searchParams.get('exp') ?? 0),
          sig: url.searchParams.get('sig') ?? '',
          contentType: String(req.headers['content-type'] ?? ''),
          contentLength: Number(req.headers['content-length'] ?? -1),
          bytes: new Uint8Array(bytes),
        });
        if (outcome === 'ok') {
          res.writeHead(200);
          return void res.end();
        }
        return problem(res, 403, outcome === 'expired' ? 'REQUEST_EXPIRED' : 'SIGNATURE_DOES_NOT_MATCH', 'Forbidden');
      }

      // Public branding assets (CloudFront in AWS) and presigned GETs, read from the in-memory bucket.
      const objectPrefix = url.pathname.startsWith('/__dev/assets/') ? '/__dev/assets/' : url.pathname.startsWith('/__dev/objects/') ? '/__dev/objects/' : null;
      if (objectPrefix && (method === 'GET' || method === 'HEAD') && options.objects) {
        const key = url.pathname.slice(objectPrefix.length).split('/').map(decodeURIComponent).join('/');
        if (objectPrefix === '/__dev/objects/' && url.searchParams.get('read') !== '1') return problem(res, 403, 'ACCESS_DENIED', 'Forbidden');
        const head = await options.objects.head(key);
        const bytes = head ? await options.objects.read(key, head.contentLength) : null;
        if (!head || !bytes) return problem(res, 404, 'NOT_FOUND', 'Not Found');
        res.writeHead(200, { 'content-type': head.contentType ?? 'application/octet-stream', 'content-length': String(bytes.length), 'cache-control': 'no-cache' });
        return void res.end(method === 'HEAD' ? undefined : Buffer.from(bytes));
      }

      if (url.pathname === '/__dev/orgs' && method === 'POST' && options.deps) {
        let parsed: unknown;
        try {
          parsed = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        } catch {
          return problem(res, 400, 'MALFORMED_JSON', 'Bad Request');
        }
        const result = await bootstrapOrg(options.deps, parsed);
        return sendJson(res, result.status, result.body);
      }

      // The legacy id -> slug alias (public/tid/{tournamentId}.json, no spec route): CloudFront serves the object
      // at /v1/public/tid/{tournamentId}.json, so old id-based public, overlay and OBS links keep working.
      const alias = /^\/v1\/public\/tid\/([A-Za-z0-9_-]{1,64})\.json$/.exec(url.pathname);
      if (alias && (method === 'GET' || method === 'HEAD') && options.publicDir) return await serveObject(res, req, options.publicDir, `public/tid/${alias[1]}.json`);

      if (url.pathname !== BASE_PATH && !url.pathname.startsWith(`${BASE_PATH}/`)) return problem(res, 404, 'ROUTE_NOT_FOUND', 'Not Found');
      const match = matchRoute(method === 'HEAD' ? 'GET' : method, url.pathname.slice(BASE_PATH.length) || '/');
      if (match === 'not-found') return problem(res, 404, 'ROUTE_NOT_FOUND', 'Not Found');
      if (match === 'method-not-allowed') return problem(res, 405, 'METHOD_NOT_ALLOWED', 'Method Not Allowed');
      if (options.publicDir && match.route.operationId in READ_MODELS) return await serveReadModel(res, req, url, match, options.publicDir);
      if (method === 'HEAD') return problem(res, 405, 'METHOD_NOT_ALLOWED', 'Method Not Allowed');

      let body: Buffer;
      try {
        body = await readBody(req);
      } catch {
        return problem(res, 413, 'PAYLOAD_TOO_LARGE', 'Payload Too Large');
      }
      const event = toEvent(req, url, match, body);
      const forwarded = options.trustForwardedFor ? req.headers['x-forwarded-for'] : undefined;
      const sourceIp = typeof forwarded === 'string' ? forwarded.split(',')[0].trim() : undefined;
      const result = await options.app.handle(sourceIp ? { ...event, requestContext: { ...event.requestContext, http: { ...event.requestContext.http, sourceIp } } } : event);
      res.writeHead(result.statusCode, result.headers ?? {});
      res.end(result.body === undefined ? undefined : result.isBase64Encoded ? Buffer.from(result.body, 'base64') : result.body);
    } catch (err) {
      options.logger?.error('dev server failure', { error: (err as Error).message });
      if (!res.headersSent) problem(res, 500, 'INTERNAL_ERROR', 'Internal Server Error');
      else res.end();
    }
  };

export interface LocalRuntimeOptions {
  /** DynamoDB Local endpoint (e.g. http://localhost:8000). Omitted: the in-process fake. */
  readonly ddbEndpoint?: string;
  readonly tableName?: string;
  /** A ready client (tests inject the fake directly). Takes precedence over ddbEndpoint. */
  readonly client?: DocumentSender;
  readonly issuerUrl?: string;
  readonly logger?: AppLogger;
  /** EMF custom metrics (tests pass a MemoryMetrics). Default: none locally. */
  readonly metrics?: AppDeps['metrics'];
  readonly rateLimitOverrides?: Partial<Record<OperationId, RateLimit | null>>;
  /** The per-credential partner key quota (tests shrink it). Default: the production quota. */
  readonly partnerRateLimit?: RateLimit | null;
  readonly clock?: AppDeps['clock'];
  /** scrypt cost for PIN hashes (tests use a cheap one). Default: the production cost. */
  readonly scryptCost?: ScryptCost;
  /** Volunteer secrets. Default: VOLUNTEER_PIN_PEPPER / VOLUNTEER_SESSION_SECRET from the environment, else local dev values. */
  readonly secrets?: SecretProvider;
  /**
   * E7 locally: the projector writing read models to `publicDir`, the WebSocket server and the stream pump feeding
   * both from the fake's change feed. Needs the in-process fake (DynamoDB Local has no change feed here).
   */
  readonly realtime?: LocalRealtimeOptions;
}

export interface LocalRealtimeOptions {
  /** Default: services/api/.local/s3 (gitignored). */
  readonly publicDir?: string;
  /** PUBLIC_WS_ENABLED: accept public live tickets on /ws and issue them (createLiveTicket). Default off (ADR-001 O4). */
  readonly publicWsEnabled?: boolean;
  /** Projector debounce per tournament (ms). */
  readonly debounceMs?: number;
  /** Stream pump batching window (ms). */
  readonly windowMs?: number;
}

export interface LocalRealtime {
  readonly publicDir: string;
  readonly projector: Projector;
  readonly broadcaster: Broadcaster;
  /** The push consumer, sending to a recording sender (no SNS locally). */
  readonly push: PushConsumer;
  readonly pushSender: RecordingPushSender;
  readonly connections: ConnectionStore;
  readonly gateway: RealtimeGateway;
  readonly ws: LocalWebSocketServer;
  readonly pump: StreamPump;
  /** Delivers every pending change and finishes every pending rebuild (tests). */
  settle(): Promise<void>;
  stop(): void;
}

export const DEFAULT_PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.local', 's3');

export interface LocalRuntime {
  readonly app: App;
  readonly deps: AppDeps;
  readonly identity: InMemoryIdentityDirectory;
  readonly issuer: LocalTokenIssuer;
  readonly client: DocumentSender;
  readonly tableName: string;
  readonly storage: 'dynamodb-local' | 'in-process-fake';
  readonly objects: MemoryObjectStore;
  readonly snapshots: RecordingSnapshotPublisher;
  readonly bugReports: RecordingBugReportForwarder;
  /** E7 local wiring (null unless `realtime` was requested and the storage is the in-process fake). */
  readonly realtime: LocalRealtime | null;
  /** The base URL presigned upload URLs point at (the listener's URL once it is known). */
  setBaseUrl(url: string): void;
}

const isFakeClient = (client: DocumentSender): client is DocumentSender & Pick<FakeDocumentClient, 'changeFeed'> =>
  typeof (client as { changeFeed?: unknown }).changeFeed === 'function';

const createLocalRealtime = (deps: AppDeps, client: DocumentSender, tableName: string, options: LocalRealtimeOptions, baseUrl: () => string, logger?: AppLogger): LocalRealtime | null => {
  if (!isFakeClient(client)) {
    logger?.warn('realtime needs the in-process fake: DynamoDB Local has no change feed here, so no stream pump, projector or broadcaster', {});
    return null;
  }
  const publicDir = options.publicDir ?? DEFAULT_PUBLIC_DIR;
  const projector = new Projector({ table: deps.table, store: new FileSystemPublicStore(publicDir), logger, clock: deps.clock, debounceMs: options.debounceMs });
  const connections = new ConnectionStore(deps.table);
  const ws = new LocalWebSocketServer((message, details) => logger?.error(message, details));
  const gateway = new RealtimeGateway({
    deps,
    store: connections,
    poster: ws,
    publicWsEnabled: options.publicWsEnabled ?? false,
    get apiBaseUrl() {
      return `${baseUrl()}/v1`;
    },
    get publicBaseUrl() {
      return `${baseUrl()}/v1/public`;
    },
  });
  ws.attach(gateway);
  const broadcaster = new Broadcaster({ deps, store: connections, poster: ws, logger });
  const pushSender = new RecordingPushSender();
  const push = new PushConsumer({ deps, sender: pushSender, logger: logger ?? deps.logger });
  const pump = new StreamPump({
    source: client.changeFeed(tableName),
    consumers: [
      { name: 'broadcaster', handle: (changes) => broadcaster.handle(changes) },
      { name: 'push', handle: (changes) => push.handle(changes) },
      {
        name: 'projector',
        handle: async (changes) => {
          projector.notify(changes);
        },
      },
    ],
    logger,
    windowMs: options.windowMs,
  }).start();
  return {
    publicDir,
    projector,
    broadcaster,
    push,
    pushSender,
    connections,
    gateway,
    ws,
    pump,
    settle: async () => {
      await pump.drain();
      await projector.flush();
      // A rebuild reads only; nothing it does feeds the stream, so one more drain catches writes made meanwhile.
      await pump.drain();
    },
    stop: () => {
      pump.stop();
      ws.closeAll();
    },
  };
};

/** Wires the app against DynamoDB Local or the fake, with the local issuer, and bootstraps the table. */
export const createLocalRuntime = async (options: LocalRuntimeOptions = {}): Promise<LocalRuntime> => {
  const tableName = options.tableName ?? 'courtmastr-dev';
  let client = options.client;
  let storage: LocalRuntime['storage'] = 'in-process-fake';
  if (!client && options.ddbEndpoint) {
    client = connectDynamo({ endpoint: options.ddbEndpoint }).client;
    storage = 'dynamodb-local';
  } else if (!client) {
    const { createFakeDocumentClient } = await import('@courtmastr/ddb-local-fake');
    client = createFakeDocumentClient();
  } else if (options.ddbEndpoint) {
    storage = 'dynamodb-local';
  }
  await ensureTable(client, tableName);
  const issuer = createLocalTokenIssuer(options.issuerUrl ?? `http://localhost:${DEFAULT_PORT}/__dev`);
  const identity = new InMemoryIdentityDirectory();
  const env = process.env;
  const secrets =
    options.secrets ?? (env.VOLUNTEER_PIN_PEPPER && env.VOLUNTEER_SESSION_SECRET ? envSecretProvider(env) : staticSecretProvider(LOCAL_DEV_SECRETS));
  let baseUrl = `http://localhost:${DEFAULT_PORT}`;
  const clock = options.clock ?? systemClock;
  const objects = new MemoryObjectStore(() => baseUrl, clock);
  const snapshots = new RecordingSnapshotPublisher();
  const bugReports = new RecordingBugReportForwarder();
  const publicWsEnabled = options.realtime?.publicWsEnabled ?? false;
  // The WebSocket URL follows the listener (an ephemeral port in tests), like the presigned upload base URL.
  const config: WorkspaceConfig = {
    ...LOCAL_WORKSPACE_CONFIG,
    publicWsEnabled,
    // Asset URLs follow the listener too, so a browser behind the Vite proxy can load uploaded branding.
    get assetBaseUrl() {
      return `${baseUrl}/__dev/assets`;
    },
    get wsUrl() {
      return `${baseUrl.replace(/^http/, 'ws')}/ws`;
    },
  };
  const deps = createDeps({
    config,
    objects,
    snapshots,
    bugReportForwarder: bugReports,
    client,
    tableName,
    accessTokens: issuer.verifier(),
    logger: options.logger,
    metrics: options.metrics,
    rateLimitOverrides: options.rateLimitOverrides,
    partnerRateLimit: options.partnerRateLimit,
    clock: options.clock,
    identity,
    secrets,
    scryptCost: options.scryptCost,
  });
  const setBaseUrl = (url: string): void => {
    baseUrl = url;
  };
  const realtime = options.realtime ? createLocalRealtime(deps, client, tableName, options.realtime, () => baseUrl, options.logger) : null;
  return { app: createApp(deps, routes), deps, identity, issuer, client, tableName, storage, objects, snapshots, bugReports, realtime, setBaseUrl };
};

export interface RunningServer {
  readonly server: Server;
  readonly url: string;
  close(): Promise<void>;
}

export const listen = (
  listener: ReturnType<typeof createRequestListener>,
  port = DEFAULT_PORT,
  host = '127.0.0.1',
  ws?: LocalWebSocketServer,
): Promise<RunningServer> =>
  new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      void listener(req, res);
    });
    if (ws) server.on('upgrade', ws.handleUpgrade);
    server.once('error', reject);
    server.listen(port, host, () => {
      const address = server.address() as AddressInfo;
      resolve({
        server,
        url: `http://${host}:${address.port}`,
        close: () =>
          new Promise((done, fail) => {
            ws?.closeAll();
            server.close((err) => (err ? fail(err) : done()));
          }),
      });
    });
  });

/**
 * Safety rails (ADR-001 4.7): refuse to run in production, against a non-local DynamoDB endpoint, or with AWS
 * credentials for a real account in the environment.
 */
export const assertLocalEnvironment = (env: NodeJS.ProcessEnv): void => {
  if (env.NODE_ENV === 'production') throw new Error('The local API runner refuses to start with NODE_ENV=production.');
  const endpoint = env.DDB_ENDPOINT;
  if (endpoint) {
    const host = new URL(endpoint).hostname;
    if (!['localhost', '127.0.0.1', '::1', '[::1]', 'dynamodb-local', 'ddb-local'].includes(host)) {
      throw new Error(`DDB_ENDPOINT must point at DynamoDB Local (localhost), not ${host}.`);
    }
  }
  const key = env.AWS_ACCESS_KEY_ID ?? '';
  if (/^(AKIA|ASIA)/.test(key) || env.AWS_PROFILE || env.AWS_SESSION_TOKEN) {
    throw new Error('Unset AWS credentials (AWS_ACCESS_KEY_ID/AWS_PROFILE/AWS_SESSION_TOKEN) before running the local API.');
  }
};
