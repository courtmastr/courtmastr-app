// API Gateway HTTP API Lambda REQUEST authorizer for the routes that accept a volunteer session or a partner API key
// (ADR-001 4.4, INT-01): HTTP APIs attach one authorizer per route, so the routes whose `security` lists
// volunteerSession or partnerKey use this one, and it accepts Cognito access tokens (aws-jwt-verify) as well as
// volunteer and kiosk session tokens and partner keys. JWT-only routes use the built-in JWT authorizer instead, which
// refuses a partner key at the gateway.
//
// It rejects before any handler compute runs (SEC-13):
//   - missing, malformed, expired, revoked (pinRevision bump) or signed-out (no VSESS item) volunteer tokens;
//   - a volunteer token whose tournament is not the path tournament (SEC-06);
//   - a kiosk token on anything but /tournaments/{id}/kiosk/* and its own /volunteer-sessions/* routes (SEC-08);
//   - a volunteer token whose role/mode matches none of the operation's volunteer:* terms;
//   - an unknown, revoked, rotated-out or malformed partner key, and a partner key whose scope matches none of the
//     operation's partner:* terms (a `read` key on a write route).
// One exception: a valid partner key whose org is suspended or lacks the partner API in its plan is let through
// (context `blocked`), so the API function answers the named 403 (ORG_SUSPENDED, PARTNER_API_NOT_IN_PLAN) and a
// restored org works on the next request instead of after a cached deny expires. The API function re-verifies the
// key and refuses before any handler runs.
// Whether a partner key's org owns the addressed tournament needs the table, like the membership terms.
// Membership-based terms still need the table, so they are left to the authz middleware, which re-verifies the
// credential (defence in depth; the per-tag Lambda never trusts this context alone).
//
// Caching: the gateway caches decisions by identity source, so configure the identity source as
// ["$request.header.Authorization", "$context.routeKey", "$context.path"]. Without the route key a decision for one
// route is reused for another; without the concrete path an allow for tournament A's route template is reused for
// tournament B (the SEC-06 check above runs on pathParameters, which the cache key would not see). TTL 300 s
// (revocation then converges within 5 minutes across the gateway). That window never reaches data: the API function
// verifies the credential again on every request, so a revoked or rotated-out partner key (or volunteer session) is
// answered 401 by the handler chain immediately, even while a cached gateway allow still exists.
import { OPERATIONS, type OperationAuthz, type OperationId } from '@courtmastr/api-schema';
import { isPartnerTerm, partnerScopeMeets, type Principal } from '../auth/principal';
import type { AppDeps } from '../context';
import { ID_PATTERN } from '../data/keys';
import { isApiError } from '../http/problem';
import type { ApiRequest } from '../http/types';
import { authenticate } from '../middleware/authenticate';
import type { PartnerKeyBlockedCode } from '../partner/credentials';

const operations = OPERATIONS as Record<OperationId, OperationAuthz>;
const BY_ROUTE_KEY = new Map<string, OperationAuthz>(Object.values(operations).map((op) => [`${op.method} ${op.path}`, op]));

/** Refusals the API function names itself (see PartnerKeyBlocked); the authorizer lets these through. */
const PARTNER_BLOCKED_CODES: ReadonlySet<string> = new Set<PartnerKeyBlockedCode>(['ORG_SUSPENDED', 'PARTNER_API_NOT_IN_PLAN']);

const KIOSK_PATH = /^\/tournaments\/\{tournamentId\}\/kiosk\//;
const SESSION_PATH = /^\/volunteer-sessions\//;

export interface AuthorizerRequest {
  /** "METHOD /path/{param}" as API Gateway reports it, with or without the /v1 base path. */
  readonly routeKey: string;
  readonly authorization?: string;
  readonly pathParameters?: Readonly<Record<string, string | undefined>>;
  readonly sourceIp?: string;
}

export type AuthorizerContext = Record<string, string | number | boolean>;

export type AuthorizerDecision =
  | { readonly isAuthorized: true; readonly context: AuthorizerContext }
  | { readonly isAuthorized: false; readonly reason: string };

const deny = (reason: string): AuthorizerDecision => ({ isAuthorized: false, reason });

/** Pure decision: no I/O beyond the injected verifiers. */
export const decideAccess = async (input: AuthorizerRequest, deps: AppDeps): Promise<AuthorizerDecision> => {
  // Routes may be declared with the /v1 base path (the spec's server URL) or without it.
  const operation = BY_ROUTE_KEY.get(input.routeKey.replace(/^([A-Z]+) \/v1(?=\/)/, '$1 '));
  if (!operation) return deny('unknown route');
  if (operation.security.length === 0) return { isAuthorized: true, context: { principal: 'anonymous' } };

  const request: ApiRequest = {
    requestId: 'authorizer',
    method: operation.method,
    path: operation.path,
    routeKey: input.routeKey,
    sourceIp: input.sourceIp ?? '0.0.0.0',
    headers: input.authorization ? { authorization: input.authorization } : {},
    pathParams: {},
    query: {},
    rawBody: undefined,
    body: undefined,
  };
  let principal: Principal;
  try {
    principal = await authenticate(operation, request, deps, deps.logger);
  } catch (err) {
    if (isApiError(err) && err.status === 403 && PARTNER_BLOCKED_CODES.has(err.code)) {
      return { isAuthorized: true, context: { principal: 'partner', blocked: err.code } };
    }
    if (isApiError(err)) return deny('invalid credential');
    throw err;
  }

  if (principal.kind === 'user') {
    return {
      isAuthorized: true,
      context: {
        principal: 'user',
        sub: principal.sub,
        groups: principal.groups.join(','),
        ...(principal.userId ? { uid: principal.userId } : {}),
      },
    };
  }
  if (principal.kind === 'partner') {
    // The scope must fit a partner term of the operation; the org check is left to the authz middleware.
    const terms = operation.authz.anyOf as readonly string[];
    const fits = terms.some((term) => isPartnerTerm(term) && (term !== 'partner:read' || operation.method === 'GET') && partnerScopeMeets(principal.scope, term));
    if (!fits) return deny('operation does not accept this partner scope');
    return { isAuthorized: true, context: { principal: 'partner', credentialId: principal.credentialId, orgId: principal.orgId, scope: principal.scope } };
  }
  if (principal.kind !== 'volunteer') return deny('no credential');

  const pathTournament = input.pathParameters?.tournamentId;
  if (operation.path.includes('{tournamentId}')) {
    if (typeof pathTournament !== 'string' || !ID_PATTERN.test(pathTournament)) return deny('bad tournament id');
    if (pathTournament !== principal.tournamentId) return deny('volunteer token is for another tournament');
  } else if (!SESSION_PATH.test(operation.path)) {
    return deny('volunteer tokens are scoped to one tournament');
  }
  if (principal.mode === 'kiosk' && !KIOSK_PATH.test(operation.path) && !SESSION_PATH.test(operation.path)) {
    return deny('kiosk sessions are accepted only on kiosk routes');
  }
  const term = principal.mode === 'kiosk' ? 'volunteer:kiosk' : `volunteer:${principal.role}`;
  if (!(operation.authz.anyOf as readonly string[]).includes(term)) return deny(`operation does not accept ${term}`);

  return {
    isAuthorized: true,
    context: {
      principal: 'volunteer',
      tournamentId: principal.tournamentId,
      role: principal.role,
      mode: principal.mode,
      sessionId: principal.sessionId,
      pinRevision: principal.pinRevision,
      expiresAtMs: principal.expiresAtMs,
    },
  };
};

/** The HTTP API (payload 2.0) REQUEST authorizer event fields this authorizer reads. */
export interface HttpApiAuthorizerEvent {
  readonly type: 'REQUEST';
  readonly routeKey: string;
  readonly headers?: Readonly<Record<string, string | undefined>>;
  readonly pathParameters?: Readonly<Record<string, string | undefined>>;
  readonly requestContext?: { readonly requestId?: string; readonly http?: { readonly sourceIp?: string } };
}

/**
 * Simple-response adapter (enableSimpleResponses: true). A completed decision is returned (allow or deny, both cached
 * by the gateway for the TTL). An internal failure (DynamoDB, SSM) is thrown instead (A-04): the gateway answers 500
 * and caches nothing, so a blip never locks a scorer or a partner key out for the cache TTL.
 */
export const createRequestAuthorizer =
  (deps: AppDeps) =>
  async (event: HttpApiAuthorizerEvent): Promise<{ isAuthorized: boolean; context?: AuthorizerContext }> => {
    try {
      const decision = await decideAccess(
        {
          routeKey: event.routeKey,
          authorization: event.headers?.authorization ?? event.headers?.Authorization,
          pathParameters: event.pathParameters,
          sourceIp: event.requestContext?.http?.sourceIp,
        },
        deps,
      );
      if (decision.isAuthorized) return { isAuthorized: true, context: decision.context };
      deps.logger.info('authorizer denied', { routeKey: event.routeKey, reason: decision.reason });
      return { isAuthorized: false };
    } catch (err) {
      deps.logger.error('authorizer failure', { error: err instanceof Error ? err.message : String(err) });
      throw err;
    }
  };
