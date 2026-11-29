// The middleware chain of ADR-001 4.4, in order:
//   request id + logger -> route (routeKey -> operationId) -> 1 authenticate -> 2 path IDs -> 3 Ajv request validation
//   -> 4/5 resource + authz (default deny) -> 6 rate limit -> 7 If-Match + idempotency -> 8 handler
//   -> 9 problem+json mapping. (Step 10, the audit entry, is written by handlers inside their transaction.)
import { randomUUID } from 'node:crypto';
import { OPERATIONS, type OperationAuthz, type OperationId } from '@courtmastr/api-schema';
import type { AnonymousPrincipal } from './auth/principal';
import type { AppDeps, HandlerDefinition, RequestContext, RouteLoaders } from './context';
import { KeyPartError } from './data/keys';
import { TransactionConflictError } from './data/transaction';
import { toApiRequest, toProxyResult } from './http/adapter';
import { withPublicReadCors } from './http/cors';
import { IdentityDirectoryUnavailable } from './identity/directory';
import { IntegrationUnavailable } from './integrations';
import { operationDimensions, requestMetrics } from './metrics';
import { ApiError, errors, internalErrorResponse, isApiError, problemResponse } from './http/problem';
import type { ApiGatewayProxyEventV2, ApiGatewayProxyResultV2, ApiResponse } from './http/types';
import { authenticate } from './middleware/authenticate';
import { AuthzContext, authorize, partnerMayReach, resolveResource } from './middleware/authorize';
import { parseIfMatch } from './middleware/conditional';
import { beginIdempotency } from './middleware/idempotency';
import { effectiveRateLimit, enforcePartnerQuota, enforceRateLimit } from './middleware/rate-limit';
import { validatePath, validateRequest } from './middleware/validate';

const operations = OPERATIONS as Record<OperationId, OperationAuthz>;

/** routeKey ("METHOD /path/{param}", as API Gateway reports it) -> operationId. */
export const ROUTE_KEYS: ReadonlyMap<string, OperationId> = new Map(
  (Object.keys(operations) as OperationId[]).map((id) => [`${operations[id].method} ${operations[id].path}`, id]),
);

export interface App {
  handle(event: ApiGatewayProxyEventV2): Promise<ApiGatewayProxyResultV2>;
}

export type RequestOutcome = 'ok' | 'replay' | 'client_error' | 'server_error';

/** The `outcome` log field: success, idempotent replay, the caller's fault (4xx) or ours (5xx). */
export const requestOutcome = (response: ApiResponse): RequestOutcome => {
  if (response.status >= 500) return 'server_error';
  if (response.status >= 400) return 'client_error';
  return response.headers?.['idempotent-replayed'] === 'true' ? 'replay' : 'ok';
};

const ANONYMOUS: AnonymousPrincipal = { kind: 'anonymous' };

export const createApp = (deps: AppDeps, routes: RouteLoaders): App => {
  const handlerCache = new Map<OperationId, Promise<HandlerDefinition>>();

  const loadHandler = (operationId: OperationId): Promise<HandlerDefinition> | null => {
    const loader = routes[operationId];
    if (!loader) return null;
    let loaded = handlerCache.get(operationId);
    if (!loaded) {
      loaded = loader().then((definition) => {
        if (definition.operationId !== operationId) throw new Error(`Handler module for ${operationId} declares ${definition.operationId}`);
        return definition;
      });
      handlerCache.set(operationId, loaded);
    }
    return loaded;
  };

  const run = async (ctx: RequestContext): Promise<ApiResponse> => {
    const { operationId, operation, request } = ctx;
    // 1. principal (401 before anything reads the table)
    ctx.principal = await authenticate(operation, request, deps, ctx.logger);
    // 2. path IDs, 3. query/headers/body (a partner key whose scope cannot reach the route is refused first)
    await validatePath(operationId, request);
    if (ctx.principal.kind === 'partner' && !partnerMayReach(operation, ctx.principal, request.routeKey)) throw errors.forbidden();
    await validateRequest(operationId, request);
    // 4. resource, 5. authz (default deny)
    ctx.authz = new AuthzContext(ctx.principal, resolveResource(operation.authz.resource, request), deps, request, operation.authz.resource);
    await authorize(operation, ctx.authz);
    // 6. rate limit: the per-credential partner quota first, then the operation's own limit
    await enforcePartnerQuota(ctx.principal, request, deps);
    await enforceRateLimit(operationId, effectiveRateLimit(operationId, operation.rateLimit, deps), ctx.principal, request, deps);
    // 7. If-Match, idempotency
    ctx.ifMatch = parseIfMatch(request, operation.ifMatch);
    const definition = loadHandler(operationId);
    if (!definition) throw errors.notImplemented(operationId);
    const { handle: handler, selfIdempotent } = await definition;
    const start = await beginIdempotency(ctx.principal, request, deps, operation.idempotency !== 'none' && selfIdempotent !== true);
    if (start.kind === 'replay') return start.response;
    ctx.idempotency = start.handle;
    // 8. handler
    let response: ApiResponse;
    try {
      response = await handler(ctx);
    } catch (err) {
      await ctx.idempotency?.release();
      throw err;
    }
    if (ctx.idempotency) {
      if (response.status >= 200 && response.status < 300) await ctx.idempotency.complete(response);
      else await ctx.idempotency.release();
    }
    return response;
  };

  const handle = async (event: ApiGatewayProxyEventV2): Promise<ApiGatewayProxyResultV2> => {
    const started = Date.now();
    const requestId = event.requestContext?.requestId || randomUUID();
    const operationId = ROUTE_KEYS.get(event.routeKey);
    // requestId is the API Gateway request id: the x-request-id header and the correlationId of a problem response.
    const logger = deps.logger.child({
      requestId,
      operationId: operationId ?? null,
      routeKey: event.routeKey,
      tournamentId: event.pathParameters?.tournamentId ?? null,
      matchId: event.pathParameters?.matchId ?? null,
    });
    let response: ApiResponse;
    let principalKind = 'anonymous';
    try {
      if (!operationId) throw errors.notFound('ROUTE_NOT_FOUND', 'No such route.');
      const request = toApiRequest(event, requestId);
      const ctx: RequestContext = {
        operationId,
        operation: operations[operationId],
        request,
        logger,
        deps,
        now: deps.clock.now(),
        principal: ANONYMOUS,
        authz: new AuthzContext(ANONYMOUS, null, deps, request),
        ifMatch: null,
        idempotency: null,
      };
      try {
        response = await run(ctx);
      } finally {
        principalKind = ctx.principal.kind;
      }
    } catch (err) {
      response = mapError(err, requestId, logger);
    }
    // Public GETs may be read cross-origin (#231), errors included, so a partner page sees the status.
    response = withPublicReadCors(operationId ? operations[operationId] : undefined, response);
    logger.info('request completed', { status: response.status, outcome: requestOutcome(response), latencyMs: Date.now() - started, principalKind });
    deps.metrics.count(requestMetrics(operationId ? operations[operationId] : undefined, response), operationDimensions(operationId));
    return toProxyResult(response, requestId);
  };

  return { handle };
};

/** 9. Error mapping: ApiError -> its problem; races -> 409; everything else -> 500 with only a correlation id. */
export const mapError = (err: unknown, requestId: string, logger: RequestContext['logger']): ApiResponse => {
  if (isApiError(err)) return problemResponse(err, requestId);
  if (err instanceof TransactionConflictError) {
    logger.warn('transaction conflict', { reasons: err.reasons });
    return problemResponse(new ApiError(409, 'CONCURRENT_MODIFICATION', { detail: 'The resource changed concurrently; reload and retry.' }), requestId);
  }
  if (err instanceof IdentityDirectoryUnavailable) {
    logger.error('identity directory unavailable', { error: err.message });
    return problemResponse(new ApiError(503, 'IDENTITY_DIRECTORY_UNAVAILABLE', { detail: 'User directory operations are not available in this deployment yet.' }), requestId);
  }
  if (err instanceof IntegrationUnavailable) {
    logger.error('integration unavailable', { code: err.code });
    return problemResponse(new ApiError(503, err.code, { detail: 'This operation is not available in this deployment yet.' }), requestId);
  }
  if (err instanceof KeyPartError) logger.error('invalid key part reached the data layer', { error: err.message });
  else logger.error('unhandled error', { error: err instanceof Error ? { name: err.name, message: err.message, stack: err.stack } : String(err) });
  return internalErrorResponse(requestId);
};
