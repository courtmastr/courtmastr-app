// @vitest-environment node
// Unit tests for the middleware pieces in isolation (no HTTP, no table unless a fake is needed).
import { describe, expect, it } from 'vitest';
import { createFakeDocumentClient } from '@courtmastr/ddb-local-fake';
import { createApp as createApiApp } from '../src/app';
import { staticVolunteerVerifier, type AccessTokenVerifier } from '../src/auth/verifiers';
import { ensureTable } from '../src/data/table';
import { createDeps } from '../src/deps';
import { toApiRequest, toProxyResult } from '../src/http/adapter';
import { ApiError, errors, internalErrorResponse, problemResponse } from '../src/http/problem';
import type { ApiGatewayProxyEventV2, ApiRequest } from '../src/http/types';
import { ulid } from '../src/ids';
import { MemoryLogger } from '../src/logging';
import { authenticate } from '../src/middleware/authenticate';
import { AuthzContext, authorize, resolveResource } from '../src/middleware/authorize';
import { assertVersion, etag, notModified, parseIfMatch } from '../src/middleware/conditional';
import { canonicalJson, requestHash } from '../src/middleware/idempotency';
import { MembershipCache } from '../src/middleware/membership-cache';
import { hashIp, ipLimitKey, rateLimitSubject } from '../src/middleware/rate-limit';
import { toFieldErrors, validatePath, validateRequest } from '../src/middleware/validate';
import { OPERATIONS, type OperationId } from '@courtmastr/api-schema';
import { slugify } from '../src/views/tournaments';

const request = (overrides: Partial<ApiRequest> = {}): ApiRequest => ({
  requestId: 'r1',
  method: 'GET',
  path: '/tournaments/t1',
  routeKey: 'GET /tournaments/{tournamentId}',
  sourceIp: '203.0.113.7',
  headers: {},
  pathParams: {},
  query: {},
  rawBody: undefined,
  body: undefined,
  ...overrides,
});

const event = (overrides: Partial<ApiGatewayProxyEventV2> = {}): ApiGatewayProxyEventV2 => ({
  version: '2.0',
  routeKey: 'GET /me',
  rawPath: '/v1/me',
  rawQueryString: '',
  headers: {},
  isBase64Encoded: false,
  requestContext: { requestId: 'req-1', routeKey: 'GET /me', stage: 'v1', timeEpoch: 0, http: { method: 'GET', path: '/v1/me', sourceIp: '127.0.0.1' } },
  ...overrides,
});

const rejectAll: AccessTokenVerifier = { verify: () => Promise.reject(new Error('nope')) };

const makeDeps = async (accessTokens: AccessTokenVerifier = rejectAll) => {
  const client = createFakeDocumentClient();
  await ensureTable(client, 'unit');
  return createDeps({ client, tableName: 'unit', accessTokens, logger: new MemoryLogger(), volunteerTokens: staticVolunteerVerifier({}) });
};

describe('problem+json (RFC 9457)', () => {
  it('maps ApiError to a problem document with code, correlation id and headers', () => {
    const res = problemResponse(errors.unauthorized(), 'corr-1');
    expect(res.status).toBe(401);
    expect(res.contentType).toBe('application/problem+json');
    expect(res.headers).toEqual({ 'www-authenticate': 'Bearer' });
    expect(res.body).toMatchObject({ type: 'https://api.courtmastr.app/problems/unauthorized', title: 'Unauthorized', status: 401, code: 'UNAUTHORIZED', correlationId: 'corr-1' });
  });

  it('keeps extensions but never lets them override the standard members', () => {
    const res = problemResponse(new ApiError(412, 'VERSION_CONFLICT', { extensions: { current: { version: 3 }, status: 200 } }), 'c');
    expect(res.body).toMatchObject({ status: 412, current: { version: 3 } });
  });

  it('hides internals on 500', () => {
    const res = internalErrorResponse('c2');
    expect(JSON.stringify(res.body)).not.toMatch(/stack|Error:/);
    expect(res.body).toMatchObject({ status: 500, code: 'INTERNAL_ERROR', correlationId: 'c2' });
  });
});

describe('API Gateway v2 adapter', () => {
  it('normalizes headers, decodes base64 bodies and serializes results', () => {
    const req = toApiRequest(
      event({ headers: { 'Content-Type': 'application/json' }, body: Buffer.from('{"a":1}').toString('base64'), isBase64Encoded: true, queryStringParameters: { limit: '5' } }),
      'req-1',
    );
    expect(req.headers['content-type']).toBe('application/json');
    expect(req.rawBody).toBe('{"a":1}');
    expect(req.query).toEqual({ limit: '5' });
    expect(toProxyResult({ status: 204 }, 'req-1')).toEqual({ statusCode: 204, headers: { 'x-request-id': 'req-1' } });
    expect(toProxyResult({ status: 200, body: { ok: true } }, 'req-1')).toMatchObject({ body: '{"ok":true}', headers: { 'content-type': 'application/json' } });
  });

  // Issue #239: behind CloudFront the API Gateway address is a shared edge; the visitor is in x-viewer-ip (set by the
  // viewer-ip CloudFront Function) or cloudfront-viewer-address.
  it('takes the client IP from the CloudFront viewer headers only when the request carries the CloudFront origin secret', () => {
    const env = { ORIGIN_VERIFY_SECRET: 'origin-secret' };
    const edge = { requestId: 'req-1', routeKey: 'GET /me', stage: 'v1', timeEpoch: 0, http: { method: 'GET', path: '/v1/me', sourceIp: '130.176.0.1' } };
    const viaCloudFront = toApiRequest(event({ requestContext: edge, headers: { 'CloudFront-Viewer-Address': '198.51.100.7:4711', 'X-Origin-Verify': 'origin-secret' } }), 'req-1', env);
    expect(viaCloudFront.sourceIp).toBe('198.51.100.7');
    expect(viaCloudFront.headers['x-origin-verify']).toBeUndefined();
    expect(toApiRequest(event({ requestContext: edge, headers: { 'cloudfront-viewer-address': '2001:db8::7:4711', 'x-origin-verify': 'origin-secret' } }), 'req-1', env).sourceIp).toBe('2001:db8::7');

    expect(toApiRequest(event({ requestContext: edge, headers: { 'X-Viewer-Ip': '203.0.113.9', 'x-origin-verify': 'origin-secret' } }), 'req-1', env).sourceIp).toBe('203.0.113.9');
    expect(toApiRequest(event({ requestContext: edge, headers: { 'x-viewer-ip': '203.0.113.9' } }), 'req-1', env).sourceIp).toBe('130.176.0.1');

    // No header: the address API Gateway saw.
    expect(toApiRequest(event({ requestContext: edge, headers: { 'x-origin-verify': 'origin-secret' } }), 'req-1', env).sourceIp).toBe('130.176.0.1');
    // A direct caller of the execute-api endpoint cannot choose its own address: no secret, a wrong one, or none configured.
    const spoofed = { 'cloudfront-viewer-address': '198.51.100.7:4711', 'x-forwarded-for': '198.51.100.7' };
    expect(toApiRequest(event({ requestContext: edge, headers: spoofed }), 'req-1', env).sourceIp).toBe('130.176.0.1');
    expect(toApiRequest(event({ requestContext: edge, headers: { ...spoofed, 'x-origin-verify': 'guess' } }), 'req-1', env).sourceIp).toBe('130.176.0.1');
    expect(toApiRequest(event({ requestContext: edge, headers: { ...spoofed, 'x-origin-verify': '' } }), 'req-1', {}).sourceIp).toBe('130.176.0.1');
  });

  it('answers unknown route keys with 404 and attaches the request id', async () => {
    const app = createApiApp(await makeDeps(), {});
    const res = await app.handle(event({ routeKey: 'GET /nope' }));
    expect(res.statusCode).toBe(404);
    expect(res.headers?.['x-request-id']).toBe('req-1');
  });

  it('answers 501 for operations without a handler only after authn and authz pass', async () => {
    const deps = await makeDeps({ verify: async () => ({ sub: 'admin-sub', groups: ['admin'], uid: 'u-admin' }) });
    const app = createApiApp(deps, {});
    const res = await app.handle(event({ routeKey: 'GET /users', headers: { authorization: 'Bearer a.b.c' } }));
    expect(res.statusCode).toBe(501);
    const anonymous = await app.handle(event({ routeKey: 'GET /users' }));
    expect(anonymous.statusCode).toBe(401);
  });
});

describe('validation', () => {
  it('reports unknown and missing fields as JSON pointers', () => {
    const errs = toFieldErrors('body', [
      { instancePath: '', keyword: 'additionalProperties', params: { additionalProperty: 'role' }, schemaPath: '', message: 'must NOT have additional properties' },
      { instancePath: '/settings', keyword: 'required', params: { missingProperty: 'pointsToWin' }, schemaPath: '', message: 'required' },
    ]);
    expect(errs).toEqual([
      expect.objectContaining({ pointer: '/role', code: 'unknown_field' }),
      expect.objectContaining({ pointer: '/settings/pointsToWin', code: 'required' }),
    ]);
    expect(toFieldErrors('query', [{ instancePath: '/limit', keyword: 'maximum', params: {}, schemaPath: '', message: 'max' }])[0].pointer).toBe('limit');
  });

  it('pattern-checks path IDs before anything else', async () => {
    await expect(validatePath('getTournament', request({ pathParams: { tournamentId: 'a#b' } }))).rejects.toMatchObject({ status: 400, code: 'INVALID_PATH_PARAMETER' });
    await expect(validatePath('getTournament', request({ pathParams: { tournamentId: 't_1-A' } }))).resolves.toBeUndefined();
  });

  it('coerces query values, applies defaults and rejects unknown query parameters', async () => {
    const req = request({ query: { limit: '10' }, pathParams: { tournamentId: 't1' } });
    await validateRequest('listTournamentMembers', req);
    expect(req.query.limit).toBe(10);
    const withDefault = request({ pathParams: { tournamentId: 't1' } });
    await validateRequest('listTournamentMembers', withDefault);
    expect(withDefault.query.limit).toBe(25);
    await expect(validateRequest('getTournament', request({ query: { x: '1' } }))).rejects.toMatchObject({ status: 400 });
  });

  it('splits form-style array query parameters (style form, explode false) and validates each item', async () => {
    const one = request({ query: { status: 'ready' }, pathParams: { tournamentId: 't1' } });
    await validateRequest('listMatches', one);
    expect(one.query.status).toEqual(['ready']);
    const many = request({ query: { status: 'ready,in_progress' }, pathParams: { tournamentId: 't1' } });
    await validateRequest('listMatches', many);
    expect(many.query.status).toEqual(['ready', 'in_progress']);
    await expect(validateRequest('listMatches', request({ query: { status: 'ready,bogus' }, pathParams: { tournamentId: 't1' } }))).rejects.toMatchObject({
      status: 400,
      code: 'VALIDATION_FAILED',
      errors: [expect.objectContaining({ pointer: 'status' })],
    });
    const registrations = request({ query: { status: 'approved,pending' }, pathParams: { tournamentId: 't1' } });
    await validateRequest('listRegistrations', registrations);
    expect(registrations.query.status).toEqual(['approved', 'pending']);
  });

  it('answers 428 PRECONDITION_REQUIRED (not 400) on every operation whose spec requires If-Match', async () => {
    const required = (Object.keys(OPERATIONS) as OperationId[]).filter((id) => OPERATIONS[id].ifMatch === 'required');
    expect(required.length).toBeGreaterThan(0);
    // Query parameters are checked first; undoCourtCall names its match in the query.
    const queries: Partial<Record<OperationId, Record<string, string>>> = { undoCourtCall: { matchId: 'm1' } };
    for (const id of required) {
      await expect(validateRequest(id, request({ pathParams: {}, query: queries[id] ?? {} })), id).rejects.toMatchObject({ status: 428, code: 'PRECONDITION_REQUIRED' });
    }
  });

  it('requires JSON for bodies and rejects bodies on operations without one', async () => {
    const body = JSON.stringify({ displayName: 'A' });
    await expect(validateRequest('createMyProfile', request({ rawBody: body, headers: { 'content-type': 'text/plain' } }))).rejects.toMatchObject({ code: 'UNSUPPORTED_MEDIA_TYPE' });
    const ok = request({ rawBody: body, headers: { 'content-type': 'application/json; charset=utf-8' } });
    await validateRequest('createMyProfile', ok);
    expect(ok.body).toEqual({ displayName: 'A' });
    await expect(validateRequest('getMe', request({ rawBody: '{}', headers: { 'content-type': 'application/json' } }))).rejects.toMatchObject({ status: 400 });
    await expect(
      validateRequest('createMyProfile', request({ rawBody: JSON.stringify({ displayName: 'x'.repeat(121) }), headers: { 'content-type': 'application/json' } })),
    ).rejects.toMatchObject({ status: 400 });
  });
});

describe('authentication', () => {
  it('accepts only the credential kinds the operation declares', async () => {
    const deps = await makeDeps({ verify: async () => ({ sub: 'sub-1', groups: ['admin', 'organizer'], uid: 'u1', email: 'a@b.test' }) });
    const op = OPERATIONS.getMe;
    const principal = await authenticate(op, request({ headers: { authorization: 'Bearer h.p.s' } }), deps, deps.logger);
    expect(principal).toMatchObject({ kind: 'user', sub: 'sub-1', userId: 'u1', isPlatformAdmin: true });
    await expect(authenticate(op, request({ headers: { authorization: 'Bearer opaque' } }), deps, deps.logger)).rejects.toMatchObject({ status: 401 });
    await expect(authenticate(op, request({ headers: { authorization: 'Basic abc' } }), deps, deps.logger)).rejects.toMatchObject({ status: 401 });
    await expect(authenticate(op, request(), deps, deps.logger)).rejects.toMatchObject({ status: 401 });
  });

  it('treats malformed identity claims as an invalid credential', async () => {
    const deps = await makeDeps({ verify: async () => ({ sub: 'a#b', groups: [] }) });
    await expect(authenticate(OPERATIONS.getMe, request({ headers: { authorization: 'Bearer h.p.s' } }), deps, deps.logger)).rejects.toMatchObject({ status: 401 });
  });

  it('routes opaque bearer tokens to the volunteer verifier on volunteer operations', async () => {
    const client = createFakeDocumentClient();
    await ensureTable(client, 'unit');
    const deps = createDeps({
      client,
      tableName: 'unit',
      accessTokens: rejectAll,
      logger: new MemoryLogger(),
      volunteerTokens: staticVolunteerVerifier({ vtok: { tournamentId: 't1', role: 'scorekeeper', mode: 'staff', sessionId: 's1', pinRevision: 1, expiresAtMs: 4102444800000 } }),
    });
    const op = OPERATIONS.scorePoint;
    const principal = await authenticate(op, request({ headers: { authorization: 'Bearer vtok' } }), deps, deps.logger);
    expect(principal).toMatchObject({ kind: 'volunteer', tournamentId: 't1', sessionId: 's1' });
  });
});

describe('authorization', () => {
  it('resolves resource templates from validated path params and the body', () => {
    expect(resolveResource('tournament:{tournamentId}', request({ pathParams: { tournamentId: 't1' } }))).toEqual({ kind: 'tournament', id: 't1' });
    expect(resolveResource('org:{body.orgId}', request({ body: { orgId: 'o1' } }))).toEqual({ kind: 'org', id: 'o1' });
    expect(resolveResource('org:{body.orgId}', request({ body: { orgId: 'o#1' } }))).toBeNull();
    expect(resolveResource(null, request())).toBeNull();
  });

  it('denies by default: no entry, unknown terms and unresolvable resources grant nothing', async () => {
    const deps = await makeDeps();
    const user = { kind: 'user' as const, sub: 's', userId: 'u1', groups: [], isPlatformAdmin: false };
    await expect(authorize(undefined, new AuthzContext(user, null, deps, request()))).rejects.toMatchObject({ status: 403 });
    const unknownTerm = { ...OPERATIONS.getMe, authz: { anyOf: ['everyone'], resource: null, audit: false } } as unknown as Parameters<typeof authorize>[0];
    await expect(authorize(unknownTerm, new AuthzContext(user, null, deps, request()))).rejects.toMatchObject({ status: 403 });
    await expect(authorize(OPERATIONS.getTournament, new AuthzContext(user, null, deps, request()))).rejects.toMatchObject({ status: 403 });
  });

  it('applies volunteer terms only to the token tournament, in staff mode; kiosk only on /kiosk routes', async () => {
    const deps = await makeDeps();
    const staff = { kind: 'volunteer' as const, tournamentId: 't1', role: 'checkin' as const, mode: 'staff' as const, sessionId: 's', pinRevision: 1, expiresAtMs: 4102444800000 };
    const kiosk = { ...staff, mode: 'kiosk' as const };
    const tournament = { kind: 'tournament', id: 't1' };
    const other = { kind: 'tournament', id: 't2' };
    const checkInRoute = request({ routeKey: 'POST /tournaments/{tournamentId}/registrations/{registrationId}/check-in' });
    const kioskRoute = request({ routeKey: 'POST /tournaments/{tournamentId}/kiosk/self-check-ins' });
    expect(await new AuthzContext(staff, tournament, deps, checkInRoute).satisfies('volunteer:checkin')).toBe(true);
    expect(await new AuthzContext(staff, other, deps, checkInRoute).satisfies('volunteer:checkin')).toBe(false);
    expect(await new AuthzContext(staff, tournament, deps, checkInRoute).satisfies('volunteer:scorekeeper')).toBe(false);
    expect(await new AuthzContext(kiosk, tournament, deps, checkInRoute).satisfies('volunteer:checkin')).toBe(false);
    expect(await new AuthzContext(kiosk, tournament, deps, checkInRoute).satisfies('volunteer:kiosk')).toBe(false);
    expect(await new AuthzContext(kiosk, tournament, deps, kioskRoute).satisfies('volunteer:kiosk')).toBe(true);
  });

  it('`self` means /me routes, self-scoped lists or a path userId equal to the caller', async () => {
    const deps = await makeDeps();
    const user = { kind: 'user' as const, sub: 's', userId: 'u1', groups: [], isPlatformAdmin: false };
    expect(await new AuthzContext(user, null, deps, request({ routeKey: 'PATCH /me' })).satisfies('self')).toBe(true);
    // Self-scoped lists (E5): any profile holder passes, and the handler returns only the caller's own items.
    expect(await new AuthzContext(user, null, deps, request({ routeKey: 'GET /merge-requests' })).satisfies('self')).toBe(true);
    expect(await new AuthzContext(user, null, deps, request({ routeKey: 'GET /reviews' })).satisfies('self')).toBe(false);
    expect(await new AuthzContext({ ...user, userId: null }, null, deps, request({ routeKey: 'GET /merge-requests' })).satisfies('self')).toBe(false);
    const leave = request({ routeKey: 'DELETE /tournaments/{tournamentId}/members/{userId}', pathParams: { tournamentId: 't1', userId: 'u1' } });
    expect(await new AuthzContext(user, { kind: 'tournament', id: 't1' }, deps, leave).satisfies('self')).toBe(true);
    const evict = request({ routeKey: leave.routeKey, pathParams: { tournamentId: 't1', userId: 'u2' } });
    expect(await new AuthzContext(user, { kind: 'tournament', id: 't1' }, deps, evict).satisfies('self')).toBe(false);
  });
});

describe('rate-limit subjects', () => {
  const user = { kind: 'user' as const, sub: 'sub1', userId: 'u1', groups: [], isPlatformAdmin: false };
  const volunteer = { kind: 'volunteer' as const, tournamentId: 't1', role: 'scorekeeper' as const, mode: 'staff' as const, sessionId: 's9', pinRevision: 1, expiresAtMs: 4102444800000 };
  it('follows the spec key kinds and never contains #', () => {
    const req = request({ pathParams: { tournamentId: 't1' } });
    expect(rateLimitSubject('sub', user, req, 'salt')).toBe('u1');
    expect(rateLimitSubject('session', volunteer, req, 'salt')).toBe('vol:s9');
    expect(rateLimitSubject('credential', volunteer, req, 'salt')).toBe('vol:s9');
    expect(rateLimitSubject('credential+ip', user, req, 'salt')).toMatch(/^u1:ip:[0-9a-f]{16}$/);
    expect(rateLimitSubject('tournament', user, req, 'salt')).toBe('t:t1');
    expect(rateLimitSubject('credential', { kind: 'anonymous' }, req, 'salt')).toMatch(/^ip:[0-9a-f]{16}$/);
    expect(rateLimitSubject('credential', { kind: 'anonymous' }, req, 'salt')).not.toContain('203.0.113.7');
  });
  it('counts an IPv6 client by its /64 so rotating addresses inside one subnet shares a bucket', () => {
    expect(ipLimitKey('203.0.113.7')).toBe('203.0.113.7');
    expect(ipLimitKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toBe('2001:db8:1:2::/64');
    expect(ipLimitKey('2001:0DB8:0001:0002::1')).toBe('2001:db8:1:2::/64');
    expect(ipLimitKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(ipLimitKey('::ffff:203.0.113.7')).toBe('::ffff:203.0.113.7');
    expect(ipLimitKey('::ffff:102:304')).toBe('::ffff:102:304');
    expect(ipLimitKey('not an address')).toBe('not an address');
    expect(hashIp('2001:db8:1:2::1', 'salt')).toBe(hashIp('2001:db8:1:2:ffff:ffff:ffff:ffff', 'salt'));
    expect(hashIp('2001:db8:1:2::1', 'salt')).not.toBe(hashIp('2001:db8:1:3::1', 'salt'));
  });
});

describe('idempotency hashing', () => {
  it('ignores key order and whitespace but not values, method or path', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, 2], c: null } })).toBe('{"a":{"c":null,"d":[1,2]},"b":1}');
    const base = request({ method: 'POST', path: '/tournaments', body: { a: 1, b: 2 } });
    expect(requestHash(base)).toBe(requestHash({ ...base, body: { b: 2, a: 1 } }));
    expect(requestHash(base)).not.toBe(requestHash({ ...base, body: { a: 1, b: 3 } }));
    expect(requestHash(base)).not.toBe(requestHash({ ...base, path: '/tournaments/x' }));
  });
});

describe('If-Match / ETag helpers', () => {
  it('parses strong ETags, enforces required headers and compares versions', () => {
    expect(etag(4)).toBe('"4"');
    expect(parseIfMatch(request({ headers: { 'if-match': '"4"' } }), 'optional')).toBe(4);
    expect(parseIfMatch(request(), 'optional')).toBeNull();
    expect(() => parseIfMatch(request(), 'required')).toThrow(expect.objectContaining({ status: 428 }));
    expect(() => parseIfMatch(request({ headers: { 'if-match': 'W/"4"' } }), 'optional')).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => assertVersion(3, 4)).toThrow(expect.objectContaining({ status: 412 }));
    expect(() => assertVersion(null, 4)).not.toThrow();
    expect(notModified(request({ headers: { 'if-none-match': 'W/"4", "5"' } }), 4)).toBe(true);
    expect(notModified(request({ headers: { 'if-none-match': '"3"' } }), 4)).toBe(false);
  });
});

describe('membership cache', () => {
  it('caches within the TTL, can skip caching misses, and invalidates', async () => {
    let now = 0;
    const cache = new MembershipCache({ now: () => new Date(now) }, 30_000);
    let loads = 0;
    const load = async (): Promise<string> => {
      loads += 1;
      return 'v';
    };
    await cache.get('k', load);
    await cache.get('k', load);
    expect(loads).toBe(1);
    now = 31_000;
    await cache.get('k', load);
    expect(loads).toBe(2);
    cache.invalidate('k');
    await cache.get('k', load);
    expect(loads).toBe(3);
    let nullLoads = 0;
    const miss = async (): Promise<null> => {
      nullLoads += 1;
      return null;
    };
    await cache.get('m', miss, { cacheNull: false });
    await cache.get('m', miss, { cacheNull: false });
    expect(nullLoads).toBe(2);
  });
});

describe('ids and slugs', () => {
  it('makes sortable ULIDs that match the Id pattern', () => {
    const a = ulid(1_000);
    const b = ulid(2_000);
    expect(a).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(a < b).toBe(true);
  });

  it('slugifies names into the Slug pattern', () => {
    expect(slugify('Spring Open 2026!')).toBe('spring-open-2026');
    expect(slugify('Ünïcödé — Cup')).toBe('unicode-cup');
    expect(slugify('###')).toBe('tournament');
    expect(slugify('a'.repeat(100))).toHaveLength(58);
  });
});
