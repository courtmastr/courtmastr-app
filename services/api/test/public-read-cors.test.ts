// @vitest-environment node
// Cross-origin public reads (issue #231): public GETs answer with Access-Control-Allow-Origin: * (errors too, so a
// partner page can read the status) and never allow credentials; authenticated routes and public writes get no
// CORS header at all.
import { OPERATIONS, type OperationAuthz } from '@courtmastr/api-schema';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isPublicRead, withPublicReadCors } from '../src/http/cors';
import { startHarness, type Harness, type TestUser } from './support/harness';
import { expectStatus } from './support/workspace';

let h: Harness;
let member: TestUser;

const ORIGIN = { origin: 'https://club.example' };

beforeAll(async () => {
  h = await startHarness();
  member = await h.user('cors-member');
});

afterAll(async () => {
  await h.close();
});

describe('public read CORS', () => {
  it('lets any origin read public GETs, without credentials', async () => {
    for (const path of ['/v1/public/health', '/v1/public/reviews']) {
      const res = expectStatus(await h.call('GET', path, { headers: ORIGIN }), 200);
      expect(res.headers.get('access-control-allow-origin'), path).toBe('*');
      expect(res.headers.get('access-control-allow-credentials'), path).toBeNull();
      expect(res.headers.get('access-control-expose-headers'), path).toContain('ETag');
    }
  });

  it('adds the header to public GET errors too', async () => {
    const res = await h.call('GET', '/v1/public/players/no-such-player', { headers: ORIGIN });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('never adds CORS headers to authenticated routes or public writes', async () => {
    const me = expectStatus(await h.call('GET', '/v1/me', { token: member.token, headers: ORIGIN }), 200);
    expect(me.headers.get('access-control-allow-origin')).toBeNull();
    const anonymous = await h.call('GET', '/v1/me', { headers: ORIGIN });
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get('access-control-allow-origin')).toBeNull();
    const write = await h.call('POST', '/v1/public/client-errors', { headers: ORIGIN, body: {} });
    expect(write.headers.get('access-control-allow-origin')).toBeNull();
  });
});

describe('isPublicRead', () => {
  const operations = Object.values(OPERATIONS) as OperationAuthz[];

  it('covers exactly the GET operations under /public/* without security', () => {
    const reads = operations.filter(isPublicRead).map((op) => op.operationId);
    expect(reads).toContain('healthCheck');
    expect(reads).toContain('getPublicSchedule');
    expect(reads).not.toContain('issueVolunteerSession');
    for (const op of operations.filter(isPublicRead)) {
      expect(op.security, op.operationId).toEqual([]);
      expect(op.method, op.operationId).toBe('GET');
    }
    for (const op of operations.filter((o) => o.security.length > 0)) expect(isPublicRead(op), op.operationId).toBe(false);
  });

  it('leaves other responses unchanged', () => {
    const response = { status: 200, headers: { etag: '"1"' } };
    expect(withPublicReadCors(undefined, response)).toBe(response);
    expect(withPublicReadCors({ method: 'POST', path: '/public/reviews', security: [] }, response)).toBe(response);
  });
});
