// Integration harness: the real app behind the local HTTP shim, on an ephemeral port, against DynamoDB Local when
// DDB_ENDPOINT is set (a fresh table per suite, created with its GSIs from table-schema.ts, i.e. DYNAMODB_DESIGN) or
// the in-process fake otherwise. Requests go over real HTTP. `npm run test:api:ddb` runs these suites on DynamoDB Local.
import { randomUUID } from 'node:crypto';
import { DeleteTableCommand, UpdateTableCommand } from '@aws-sdk/client-dynamodb';
import { ScanCommand } from '@aws-sdk/lib-dynamodb';
import type { OperationId, RateLimit } from '@courtmastr/api-schema';
import { createLocalRuntime, createRequestListener, listen, type LocalRealtimeOptions, type LocalRuntime, type RunningServer } from '../../dev/server';
import { keys } from '../../src/data/keys';
import type { Clock } from '../../src/ids';
import { MemoryLogger } from '../../src/logging';
import { MemoryMetrics } from '../../src/metrics';
import { TEST_SCRYPT_COST } from '../../src/volunteer/pin';

export class TestClock implements Clock {
  private offsetMs = 0;

  now(): Date {
    return new Date(Date.now() + this.offsetMs);
  }

  advance(seconds: number): void {
    this.offsetMs += seconds * 1000;
  }
}

export interface ApiResult<T = Record<string, unknown>> {
  readonly status: number;
  readonly headers: Headers;
  readonly body: T;
}

export interface CallOptions {
  readonly token?: string;
  readonly body?: unknown;
  /** Raw body text (sent as-is). */
  readonly rawBody?: string;
  readonly headers?: Record<string, string>;
}

export interface Harness {
  readonly runtime: LocalRuntime;
  readonly server: RunningServer;
  readonly clock: TestClock;
  readonly logger: MemoryLogger;
  /** The EMF custom metrics the app emitted. */
  readonly metrics: MemoryMetrics;
  /** Unique per suite, so suites can share one DynamoDB Local instance. */
  readonly prefix: string;
  call<T = Record<string, unknown>>(method: string, path: string, options?: CallOptions): Promise<ApiResult<T>>;
  token(sub: string, groups?: string[]): Promise<string>;
  /** A signed-in user with a profile. */
  user(name: string, options?: { groups?: string[] }): Promise<TestUser>;
  /** An org with `admin` as its org admin (written directly: the org routes are E5). */
  org(admin: TestUser, extraMembers?: { user: TestUser; role: 'admin' | 'organizer' }[]): Promise<string>;
  tournament(owner: TestUser, orgId: string, overrides?: Record<string, unknown>): Promise<Record<string, unknown> & { id: string }>;
  addMember(actor: TestUser, tournamentId: string, user: TestUser, role: 'organizer' | 'scorekeeper' | 'checkin'): Promise<ApiResult>;
  /** A fresh access token for an existing persona, with the groups the directory holds now. */
  refreshToken(user: TestUser): Promise<string>;
  /** Sets a volunteer PIN through setVolunteerPin (200 expected). */
  setPin(actor: TestUser, tournamentId: string, role: 'scorekeeper' | 'checkin', pin: string): Promise<void>;
  /** PIN exchange through POST /public/volunteer-sessions; returns the raw result. */
  exchangePin(input: { tournamentId: string; role: 'scorekeeper' | 'checkin'; pin: string; mode?: 'staff' | 'kiosk'; ip?: string; linkCode?: string }): Promise<ApiResult>;
  /** A volunteer session token (201 expected). */
  volunteer(tournamentId: string, role: 'scorekeeper' | 'checkin', pin: string, options?: { mode?: 'staff' | 'kiosk'; ip?: string }): Promise<string>;
  /** A partner API key of `orgId`, created by its org admin through createPartnerCredential (201 expected). */
  /** Issues a partner key; turns the org's `partnerApi` entitlement on first (keys need a paid plan). */
  partnerKey(admin: TestUser, orgId: string, scope: 'read' | 'sync' | 'manage', name?: string): Promise<PartnerKey>;
  /** Sets the org's `partnerApi` entitlement directly on the org item, as billing or a platform admin would. */
  setPartnerApi(orgId: string, on: boolean): Promise<void>;
  /** Every item in the table (in-process fake or DynamoDB Local). */
  scanTable(): Promise<Record<string, unknown>[]>;
  close(): Promise<void>;
}

export interface PartnerKey {
  readonly id: string;
  readonly token: string;
}

export interface TestUser {
  readonly sub: string;
  readonly id: string;
  readonly token: string;
}

export const startHarness = async (
  options: { rateLimitOverrides?: Partial<Record<OperationId, RateLimit | null>>; partnerRateLimit?: RateLimit | null; realtime?: LocalRealtimeOptions } = {},
): Promise<Harness> => {
  const prefix = `t${randomUUID().slice(0, 8)}`;
  const clock = new TestClock();
  const logger = new MemoryLogger();
  const metrics = new MemoryMetrics();
  // The realtime wiring (stream pump, projector, broadcaster) reads the in-process fake's change feed; DynamoDB Local's
  // stream has no poller here yet, so realtime suites stay on the fake even when DDB_ENDPOINT is set.
  const endpoint = options.realtime ? undefined : process.env.DDB_ENDPOINT;
  const runtime = await createLocalRuntime({
    ddbEndpoint: endpoint,
    tableName: endpoint ? `courtmastr-test-${prefix}` : 'courtmastr-test',
    issuerUrl: 'http://localhost/__dev',
    logger,
    metrics,
    clock,
    rateLimitOverrides: options.rateLimitOverrides,
    partnerRateLimit: options.partnerRateLimit,
    scryptCost: TEST_SCRYPT_COST,
    realtime: options.realtime,
  });
  // DynamoDB Local keeps every stream record (even of deleted tables) and each later write gets slower with their
  // count, so one CI run's suites slow down quadratically. Nothing reads the stream here (see above): switch it off.
  if (endpoint) await runtime.client.send(new UpdateTableCommand({ TableName: runtime.tableName, StreamSpecification: { StreamEnabled: false } }));
  const server = await listen(
    createRequestListener({
      app: runtime.app,
      issuer: runtime.issuer,
      deps: runtime.deps,
      identity: runtime.identity,
      objects: runtime.objects,
      trustForwardedFor: true,
      publicDir: runtime.realtime?.publicDir,
    }),
    0,
    '127.0.0.1',
    runtime.realtime?.ws,
  );
  runtime.setBaseUrl(server.url);

  const call = async <T>(method: string, path: string, opts: CallOptions = {}): Promise<ApiResult<T>> => {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    let body: string | undefined = opts.rawBody;
    if (opts.body !== undefined) {
      body = JSON.stringify(opts.body);
      headers['content-type'] ??= 'application/json';
    }
    const res = await fetch(`${server.url}${path}`, { method, headers, body });
    const text = await res.text();
    return { status: res.status, headers: res.headers, body: (text ? JSON.parse(text) : undefined) as T };
  };

  const token = async (sub: string, groups: string[] = []): Promise<string> => {
    const res = await call<{ accessToken: string }>('POST', '/__dev/token', { body: { sub, groups } });
    if (res.status !== 200) throw new Error(`token: ${res.status}`);
    return res.body.accessToken;
  };

  const user = async (name: string, userOptions: { groups?: string[] } = {}): Promise<TestUser> => {
    const sub = `${prefix}-${name}`;
    const accessToken = await token(sub, userOptions.groups);
    const res = await call<{ user: { id: string } }>('POST', '/v1/me', { token: accessToken, body: { displayName: name } });
    if (res.status !== 201 && res.status !== 200) throw new Error(`POST /me ${name}: ${res.status} ${JSON.stringify(res.body)}`);
    return { sub, id: res.body.user.id, token: accessToken };
  };

  let orgCounter = 0;
  const org = async (admin: TestUser, extraMembers: { user: TestUser; role: 'admin' | 'organizer' }[] = []): Promise<string> => {
    orgCounter += 1;
    const id = `${prefix}-org${orgCounter}`;
    const now = clock.now().toISOString();
    await runtime.deps.repos.orgs.create({ id, name: `Org ${orgCounter}`, slug: `${prefix}-org-${orgCounter}`, createdBy: admin.id, now });
    for (const member of [{ user: admin, role: 'admin' as const }, ...extraMembers]) {
      await runtime.deps.repos.memberships.putOrgMember({ orgId: id, userId: member.user.id, role: member.role, addedBy: admin.id, now });
    }
    return id;
  };

  let tournamentCounter = 0;
  const tournament = async (owner: TestUser, orgId: string, overrides: Record<string, unknown> = {}): Promise<Record<string, unknown> & { id: string }> => {
    tournamentCounter += 1;
    const res = await call<Record<string, unknown> & { id: string }>('POST', '/v1/tournaments', {
      token: owner.token,
      body: {
        name: `Open ${tournamentCounter}`,
        format: 'single_elimination',
        startDate: '2026-12-05T08:00:00Z',
        endDate: '2026-12-06T18:00:00Z',
        orgId,
        slug: `${prefix}-open-${tournamentCounter}`,
        ...overrides,
      },
    });
    if (res.status !== 201) throw new Error(`create tournament: ${res.status} ${JSON.stringify(res.body)}`);
    return res.body;
  };

  const addMember = (actor: TestUser, tournamentId: string, member: TestUser, role: 'organizer' | 'scorekeeper' | 'checkin'): Promise<ApiResult> =>
    call('POST', `/v1/tournaments/${tournamentId}/members`, { token: actor.token, body: { userId: member.id, role } });

  const refreshToken = async (member: TestUser): Promise<string> => {
    const res = await call<{ accessToken: string }>('POST', '/__dev/token', { body: { sub: member.sub } });
    if (res.status !== 200) throw new Error(`token: ${res.status}`);
    return res.body.accessToken;
  };

  const setPin = async (actor: TestUser, tournamentId: string, role: 'scorekeeper' | 'checkin', pin: string): Promise<void> => {
    const res = await call('PUT', `/v1/tournaments/${tournamentId}/volunteer-access/${role}`, { token: actor.token, body: { enabled: true, pin } });
    if (res.status !== 200) throw new Error(`setPin: ${res.status} ${JSON.stringify(res.body)}`);
  };

  const exchangePin = (input: { tournamentId: string; role: 'scorekeeper' | 'checkin'; pin: string; mode?: 'staff' | 'kiosk'; ip?: string; linkCode?: string }): Promise<ApiResult> =>
    call('POST', '/v1/public/volunteer-sessions', {
      body: { tournamentId: input.tournamentId, role: input.role, pin: input.pin, ...(input.mode ? { mode: input.mode } : {}), ...(input.linkCode ? { linkCode: input.linkCode } : {}) },
      headers: { 'x-forwarded-for': input.ip ?? '198.51.100.10' },
    });

  const volunteer = async (tournamentId: string, role: 'scorekeeper' | 'checkin', pin: string, opts: { mode?: 'staff' | 'kiosk'; ip?: string } = {}): Promise<string> => {
    const res = await exchangePin({ tournamentId, role, pin, ...opts });
    if (res.status !== 201) throw new Error(`volunteer session: ${res.status} ${JSON.stringify(res.body)}`);
    return (res.body as { sessionToken: string }).sessionToken;
  };

  const setPartnerApi = async (orgId: string, on: boolean): Promise<void> => {
    const key = keys.org(orgId);
    const current = (await runtime.deps.table.get(key, { consistent: true }))?.entitlements as Record<string, unknown> | undefined;
    await runtime.deps.table.update({
      Key: key,
      UpdateExpression: 'SET entitlements = :e',
      ConditionExpression: 'attribute_exists(PK)',
      ExpressionAttributeValues: { ':e': { ...current, partnerApi: on } },
    });
  };

  const partnerKey = async (admin: TestUser, orgId: string, scope: 'read' | 'sync' | 'manage', name = `partner-${scope}`): Promise<PartnerKey> => {
    await setPartnerApi(orgId, true);
    const res = await call<{ credential: { id: string }; token: string }>('POST', `/v1/orgs/${orgId}/partner-credentials`, { token: admin.token, body: { name, scope } });
    if (res.status !== 201) throw new Error(`partner credential: ${res.status} ${JSON.stringify(res.body)}`);
    return { id: res.body.credential.id, token: res.body.token };
  };

  const scanTable = async (): Promise<Record<string, unknown>[]> => {
    const items: Record<string, unknown>[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const out = (await runtime.client.send(new ScanCommand({ TableName: runtime.tableName, ...(start ? { ExclusiveStartKey: start } : {}) }))) as {
        Items?: Record<string, unknown>[];
        LastEvaluatedKey?: Record<string, unknown>;
      };
      items.push(...(out.Items ?? []));
      start = out.LastEvaluatedKey;
    } while (start);
    return items;
  };

  const close = async (): Promise<void> => {
    runtime.realtime?.stop();
    await server.close();
    if (endpoint) await runtime.client.send(new DeleteTableCommand({ TableName: runtime.tableName }));
  };

  return { runtime, server, clock, logger, metrics, prefix, call, token, user, org, tournament, addMember, refreshToken, setPin, exchangePin, volunteer, partnerKey, setPartnerApi, scanTable, close };
};

export const uuid = (): string => randomUUID();
