// Gateway smoke test (ARCH-11): one scripted pass through the real auth path (API Gateway -> Lambda REQUEST
// authorizer -> API function) with every kind of credential the 87 authorizer routes see: a signed-in user, a
// volunteer session, partner keys of each scope, a revoked key, a key of another org, and no credential. It builds
// its own sandbox orgs through the public API, so it runs against local, staging or any stage. The caller must be
// a platform admin.
//
// Status codes differ by target for refusals made by the Lambda REQUEST authorizer: the deployed HTTP API turns a
// simple-response `isAuthorized: false` into 403 (401 only when the Authorization header is missing), while the local
// API has no gateway and its handler chain answers 401. Pass `authorizerDenyStatus` 403 for a deployed target.
import { randomUUID } from 'node:crypto';
import { createPartnerSandbox, type SandboxCall } from './partner-sandbox';

/** One HTTP call with an optional bearer token (the smoke test switches credentials per check). */
export interface SmokeCall {
  <T>(method: string, path: string, options?: { token?: string; body?: unknown; headers?: Record<string, string> }): Promise<{ status: number; body: T }>;
}

export interface SmokeCheck {
  readonly name: string;
  readonly expected: number;
  readonly actual: number;
}

const PIN = '73519246';

export const runGatewaySmoke = async (
  call: SmokeCall,
  adminToken: string,
  label = randomUUID().slice(0, 8),
  authorizerDenyStatus: 401 | 403 = 401,
): Promise<SmokeCheck[]> => {
  const asAdmin: SandboxCall = (method, path, body) => call(method, path, { token: adminToken, body, headers: { 'idempotency-key': randomUUID() } });
  const home = await createPartnerSandbox(asAdmin, { label: `smoke-${label}` });
  const other = await createPartnerSandbox(asAdmin, { label: `smoke-${label}-other` });
  const t = home.tournamentId;
  const revoked = await asAdmin<{ credential: { id: string }; token: string }>('POST', `/v1/orgs/${home.orgId}/partner-credentials`, { name: 'Smoke revoked', scope: 'read' });
  await asAdmin('DELETE', `/v1/orgs/${home.orgId}/partner-credentials/${revoked.body.credential.id}`);
  const manage = await asAdmin<{ token: string }>('POST', `/v1/orgs/${home.orgId}/partner-credentials`, { name: 'Smoke manage', scope: 'manage' });
  await asAdmin('PUT', `/v1/tournaments/${t}/volunteer-access/scorekeeper`, { enabled: true, pin: PIN });
  const session = await call<{ sessionToken: string }>('POST', '/v1/public/volunteer-sessions', { body: { tournamentId: t, role: 'scorekeeper', pin: PIN } });

  const checks: [string, number, Promise<{ status: number }>][] = [
    ['user token reads the tournament', 200, call('GET', `/v1/tournaments/${t}`, { token: adminToken })],
    ['no credential is refused', 401, call('GET', `/v1/tournaments/${t}`)],
    ['volunteer session reads its session', 200, call('GET', '/v1/volunteer-sessions/current', { token: session.body.sessionToken })],
    ['volunteer session is refused on a staff-only route', authorizerDenyStatus, call('POST', `/v1/tournaments/${t}/categories`, { token: session.body.sessionToken, body: { name: 'X', type: 'singles', gender: 'mixed', ageGroup: 'open', format: 'single_elimination' } })],
    ['read key reads the tournament', 200, call('GET', `/v1/tournaments/${t}`, { token: home.readKey.token })],
    ['read key reads the change feed', 200, call('GET', `/v1/orgs/${home.orgId}/events`, { token: home.readKey.token })],
    ['read key cannot write', 403, call('POST', `/v1/tournaments/${t}/courts`, { token: home.readKey.token, body: { name: 'Smoke', number: 90 } })],
    ['sync key creates a court', 201, call('POST', `/v1/tournaments/${t}/courts`, { token: home.writeKey.token, body: { name: 'Smoke', number: 91 } })],
    ['sync key cannot delete the tournament', 403, call('DELETE', `/v1/tournaments/${t}`, { token: home.writeKey.token, headers: { 'if-match': '"1"' } })],
    ['manage key reads the tournament', 200, call('GET', `/v1/tournaments/${t}`, { token: manage.body.token })],
    ['revoked key is refused', authorizerDenyStatus, call('GET', `/v1/tournaments/${t}`, { token: revoked.body.token })],
    ['key of another org is refused', 403, call('GET', `/v1/tournaments/${t}`, { token: other.readKey.token })],
    ['partner key is refused on a user-only route', 401, call('GET', '/v1/me', { token: home.readKey.token })],
  ];
  const out: SmokeCheck[] = [];
  for (const [name, expected, pending] of checks) out.push({ name, expected, actual: (await pending).status });
  return out;
};
