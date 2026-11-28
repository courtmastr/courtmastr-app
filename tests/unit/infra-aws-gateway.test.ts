// @vitest-environment node
// The generated gateway artifacts of infra/terraform/aws (npm run api:gen, scripts/api/gateway.mjs) against the code
// they must agree with: the HTTP API route table covers exactly the Lambda-served operations with the right per-tag
// function and authorizer, and the CloudFront read-model rewrite computes the same S3 keys as the projector.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { OPERATIONS, READ_MODEL_ROUTES, type OperationId, type ReadModelOperationId } from '@courtmastr/api-schema';
import { objectKeyFor } from '@courtmastr/services-projector';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '..', '..');
const MODULES = path.join(ROOT, 'infra', 'terraform', 'aws', 'modules');

interface GatewayRoute {
  readonly operationId: string;
  readonly function: string;
  readonly authorizer: 'none' | 'jwt' | 'lambda';
  readonly publicWrite: boolean;
}
interface GatewayDoc {
  readonly functions: Record<string, { tag: string; operations: number; volunteerSession: boolean }>;
  readonly routes: Record<string, GatewayRoute>;
}

interface CfRequest {
  method: string;
  uri: string;
  querystring: Record<string, { value: string }>;
}
interface CfResponse {
  statusCode: number;
}

const gateway = JSON.parse(readFileSync(path.join(MODULES, 'http-api', 'routes.gen.json'), 'utf8')) as GatewayDoc;
const rewriteSource = readFileSync(path.join(MODULES, 'cdn', 'readmodel-rewrite.gen.js'), 'utf8');
const spaFallbackSource = readFileSync(path.join(MODULES, 'cdn', 'spa-fallback.js'), 'utf8');

const runFunction = (source: string, request: CfRequest): CfRequest | CfResponse => {
  const sandbox: { event: { request: CfRequest }; result?: CfRequest | CfResponse } = { event: { request } };
  runInNewContext(`${source}\nresult = handler(event);`, sandbox);
  if (!sandbox.result) throw new Error('handler returned nothing');
  return sandbox.result;
};

const rewrite = (method: string, uri: string, query: Record<string, string> = {}): CfRequest | CfResponse => {
  const querystring = Object.fromEntries(Object.entries(query).map(([k, v]) => [k, { value: v }]));
  return runFunction(rewriteSource, { method, uri, querystring });
};

const folder = (tag: string | null): string => (tag ?? 'untagged').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

describe('HTTP API route table (modules/http-api/routes.gen.json)', () => {
  const operations = OPERATIONS as Record<OperationId, (typeof OPERATIONS)[OperationId]>;
  const readModels = new Set(Object.keys(READ_MODEL_ROUTES));

  it('routes every Lambda-served operation, and no read model, to its tag function', () => {
    const expected = (Object.keys(operations) as OperationId[]).filter((id) => !readModels.has(id));
    expect(Object.values(gateway.routes).map((r) => r.operationId).sort()).toEqual(expected.sort());
    for (const [routeKey, route] of Object.entries(gateway.routes)) {
      const op = operations[route.operationId as OperationId];
      expect(routeKey).toBe(`${op.method} ${op.path}`);
      expect(route.function).toBe(folder(op.tag));
      expect(gateway.functions[route.function]).toBeDefined();
    }
  });

  it('picks the authorizer from the security alternatives', () => {
    for (const route of Object.values(gateway.routes)) {
      const security = operations[route.operationId as OperationId].security as readonly (readonly string[])[];
      // A route that accepts a volunteer session or a partner API key needs the REQUEST authorizer (the JWT one refuses both).
      const expected = security.length === 0 ? 'none' : security.some((s) => s.includes('volunteerSession') || s.includes('partnerKey')) ? 'lambda' : 'jwt';
      expect(route.authorizer, route.operationId).toBe(expected);
    }
    expect(gateway.routes['POST /public/volunteer-sessions']).toMatchObject({ authorizer: 'none', publicWrite: true });
    expect(gateway.routes['GET /public/health']).toMatchObject({ authorizer: 'none', publicWrite: false });
    // Partner credential management is for signed-in org admins only: JWT authorizer, so a partner key stops at the gateway.
    expect(gateway.routes['POST /orgs/{orgId}/partner-credentials']).toMatchObject({ authorizer: 'jwt' });
    expect(gateway.routes['GET /orgs/{orgId}/tournaments']).toMatchObject({ authorizer: 'lambda' });
  });

  it('grants the volunteer session key only to functions with a volunteerSession route', () => {
    const operationsByFunction = new Map<string, boolean>();
    for (const route of Object.values(gateway.routes)) {
      const security = operations[route.operationId as OperationId].security as readonly (readonly string[])[];
      operationsByFunction.set(route.function, (operationsByFunction.get(route.function) ?? false) || security.some((s) => s.includes('volunteerSession')));
    }
    for (const [name, fn] of Object.entries(gateway.functions)) expect(fn.volunteerSession, name).toBe(operationsByFunction.get(name) ?? false);
  });
});

describe('CloudFront read-model rewrite (modules/cdn/readmodel-rewrite.gen.js)', () => {
  const samples: Record<ReadModelOperationId, Record<string, string>> = {
    getPublicBracket: { slug: 'tnf-2026', categoryId: 'cat1', levelId: 'lvl2' },
    getPublicChampions: { slug: 'tnf-2026' },
    getPublicCourtBoard: { slug: 'tnf-2026' },
    getPublicLiveMatches: { slug: 'tnf-2026' },
    getPublicMatch: { slug: 'tnf-2026', matchId: 'm_42' },
    getPublicOrganization: { orgSlug: 'tnf' },
    getPublicParticipantSchedule: { slug: 'tnf-2026', registrationId: 'reg1' },
    getPublicSchedule: { slug: 'tnf-2026' },
    getPublicSnapshot: { slug: 'tnf-2026' },
    getPublicStandings: { slug: 'tnf-2026', categoryId: 'cat1' },
    getPublicTournament: { slug: 'tnf-2026' },
    listPublicAnnouncements: { slug: 'tnf-2026' },
    listPublicOrgTournaments: { orgSlug: 'tnf', when: 'upcoming' },
    listPublicParticipants: { slug: 'tnf-2026' },
  };

  it('maps every read-model route to the key the projector writes, ignoring other query parameters', () => {
    for (const [id, params] of Object.entries(samples) as [ReadModelOperationId, Record<string, string>][]) {
      const route = READ_MODEL_ROUTES[id];
      const uri = `/v1${route.path.replace(/\{([A-Za-z]+)\}/g, (_m, name: string) => params[name])}`;
      const query: Record<string, string> = { utm_source: 'qr' };
      for (const name of route.query) if (params[name]) query[name] = params[name];
      const result = rewrite('GET', uri, query) as CfRequest;
      expect(result.uri, id).toBe(`/${objectKeyFor(id, params)}`);
      expect(result.querystring).toEqual({});
    }
  });

  it('applies spec query defaults and drops optional key parts', () => {
    expect((rewrite('GET', '/v1/public/orgs/tnf/tournaments') as CfRequest).uri).toBe('/public/o/tnf/tournaments-all.json');
    expect((rewrite('GET', '/v1/public/tournaments/s/categories/c/bracket') as CfRequest).uri).toBe('/public/t/s/bracket-c.json');
    expect((rewrite('HEAD', '/v1/public/tid/01HXYZ.json') as CfRequest).uri).toBe('/public/tid/01HXYZ.json');
  });

  it('answers 404 for unknown paths, unsafe segments and writes', () => {
    expect((rewrite('GET', '/v1/public/tournaments/s/unknown') as CfResponse).statusCode).toBe(404);
    expect((rewrite('GET', '/v1/public/tournaments/a%2F..%2Fb/live') as CfResponse).statusCode).toBe(404);
    expect((rewrite('GET', '/v1/public/tournaments/s/categories/c/bracket', { levelId: '../x' }) as CfResponse).statusCode).toBe(404);
    expect((rewrite('POST', '/v1/public/tournaments/s/live') as CfResponse).statusCode).toBe(404);
  });
});

describe('CloudFront SPA fallback (modules/cdn/spa-fallback.js)', () => {
  const uriFor = (uri: string): string => (runFunction(spaFallbackSource, { method: 'GET', uri, querystring: {} }) as CfRequest).uri;

  it('serves index.html for app routes and leaves files alone', () => {
    expect(uriFor('/')).toBe('/index.html');
    expect(uriFor('/t/tnf')).toBe('/index.html');
    expect(uriFor('/tournaments/abc/bracket')).toBe('/index.html');
    expect(uriFor('/assets/index-abc.js')).toBe('/assets/index-abc.js');
    expect(uriFor('/manifest.webmanifest')).toBe('/manifest.webmanifest');
    expect(uriFor('/v1.2/route')).toBe('/index.html');
  });

  it('serves the static partner API reference at /developers/', () => {
    expect(uriFor('/developers')).toBe('/developers/index.html');
    expect(uriFor('/developers/')).toBe('/developers/index.html');
    expect(uriFor('/developers/openapi.yaml')).toBe('/developers/openapi.yaml');
  });
});
