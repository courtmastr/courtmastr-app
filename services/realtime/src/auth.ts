// Connection authentication ($connect) and channel authorization (subscribe), as the spec's x-websocket declares:
// the token arrives in the query string and is one of a Cognito access token, a volunteer session token, or (only
// when PUBLIC_WS_ENABLED is on) a public live ticket bound to one tournament, of a venue display when it carries `d`. Channels carry their tournament id,
// so authorization is the same tournament-scoped check as the HTTP routes (AuthzContext), plus `public-ticket`.
import type { AuthzTerm, OperationAuthz } from '@courtmastr/api-schema';
import {
  ApiError,
  AuthzContext,
  authenticate,
  createLogger,
  InvalidLiveTicket,
  looksLikeLiveTicket,
  verifyLiveTicket,
  WS_CHANNEL_PATTERN,
  type ApiRequest,
  type AppDeps,
} from '@courtmastr/services-api';
import type { ConnectionKind, StoredPrincipal } from './connections';

/** spec x-websocket channels.*.x-courtmastr-authz.anyOf (checked against api/openapi.yaml by the realtime tests). */
export const CHANNEL_AUTHZ: Record<'tournament' | 'match', readonly AuthzTerm[]> = {
  tournament: ['public-ticket', 'platform:admin', 'org:admin', 'tournament:organizer', 'tournament:scorekeeper', 'tournament:checkin', 'volunteer:checkin', 'volunteer:scorekeeper'],
  match: ['public-ticket', 'platform:admin', 'org:admin', 'tournament:organizer', 'tournament:scorekeeper', 'volunteer:scorekeeper'],
};

export interface Channel {
  readonly kind: 'tournament' | 'match';
  readonly tournamentId: string;
  readonly matchId: string | null;
  readonly name: string;
}

export const parseChannel = (name: string): Channel | null => {
  if (!WS_CHANNEL_PATTERN.test(name)) return null;
  const [kind, tournamentId, matchId] = name.split('/');
  return { kind: kind as Channel['kind'], tournamentId, matchId: matchId ?? null, name };
};

export const tournamentChannel = (tournamentId: string): string => `tournament/${tournamentId}`;
export const matchChannel = (tournamentId: string, matchId: string): string => `match/${tournamentId}/${matchId}`;

export class ConnectionRejected extends Error {
  constructor(
    readonly closeCode: 4401 | 4403 | 4429,
    reason: string,
  ) {
    super(reason);
    this.name = 'ConnectionRejected';
  }
}

export interface AuthenticatedConnection {
  readonly kind: ConnectionKind;
  readonly principal: StoredPrincipal;
  readonly credentialExpiresAtMs: number | null;
}

const WS_OPERATION: OperationAuthz = {
  operationId: 'getMe',
  method: 'GET',
  path: '/ws',
  tag: 'Realtime',
  security: [['cognitoJwt'], ['volunteerSession']],
  authz: { anyOf: [], resource: null, audit: false },
  rateLimit: null,
  idempotency: 'none',
  ifMatch: 'none',
} as unknown as OperationAuthz;

const wsRequest = (pathParams: Record<string, string>, token?: string): ApiRequest => ({
  requestId: 'ws',
  method: 'GET',
  path: '/ws',
  routeKey: 'WS /ws',
  sourceIp: '0.0.0.0',
  headers: token ? { authorization: `Bearer ${token}` } : {},
  pathParams,
  query: {},
  rawBody: undefined,
  body: undefined,
});

const jwtExpiry = (token: string): number | null => {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as { exp?: unknown };
    return typeof payload.exp === 'number' ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
};

export interface ConnectOptions {
  readonly publicWsEnabled: boolean;
  readonly nowMs: number;
}

/** $connect: who is connecting. Throws ConnectionRejected(4401) for a missing, invalid or disabled credential. */
export const authenticateConnection = async (deps: AppDeps, token: string | undefined, options: ConnectOptions): Promise<AuthenticatedConnection> => {
  if (!token) throw new ConnectionRejected(4401, 'A token query parameter is required.');
  if (looksLikeLiveTicket(token)) {
    if (!options.publicWsEnabled) throw new ConnectionRejected(4401, 'Public live tickets are not enabled.');
    try {
      const claims = verifyLiveTicket(token, [await deps.secrets.get('volunteerSessionKey')], options.nowMs);
      return {
        kind: 'public',
        principal: { kind: 'ticket', tournamentId: claims.tournamentId, ticketId: claims.ticketId, ...(claims.displayId ? { displayId: claims.displayId } : {}) },
        credentialExpiresAtMs: null,
      };
    } catch (err) {
      if (err instanceof InvalidLiveTicket) throw new ConnectionRejected(4401, 'The live ticket is invalid or expired.');
      throw err;
    }
  }
  try {
    const principal = await authenticate(WS_OPERATION, wsRequest({}, token), deps, deps.logger ?? createLogger());
    if (principal.kind === 'user') return { kind: 'staff', principal, credentialExpiresAtMs: jwtExpiry(token) };
    if (principal.kind === 'volunteer') return { kind: 'volunteer', principal, credentialExpiresAtMs: principal.expiresAtMs };
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) throw new ConnectionRejected(4401, err.detail ?? 'The token is invalid or expired.');
    throw err;
  }
  throw new ConnectionRejected(4401, 'The token is invalid.');
};

/** subscribe: may this connection receive `channel`? */
export const authorizeChannel = async (deps: AppDeps, principal: StoredPrincipal, channel: Channel): Promise<boolean> => {
  const terms = CHANNEL_AUTHZ[channel.kind];
  if (principal.kind === 'ticket') return terms.includes('public-ticket') && principal.tournamentId === channel.tournamentId;
  const az = new AuthzContext(principal, { kind: 'tournament', id: channel.tournamentId }, deps, wsRequest({ tournamentId: channel.tournamentId }), 'tournament:{tournamentId}');
  for (const term of terms) if (await az.satisfies(term)) return true;
  return false;
};
