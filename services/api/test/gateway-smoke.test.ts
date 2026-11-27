// @vitest-environment node
// The gateway smoke test (ARCH-11) itself: against the local API every check passes, so a staging failure points at
// the gateway or authorizer wiring, not at the expectations.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runGatewaySmoke } from '../dev/gateway-smoke';
import { startHarness, type Harness, type TestUser } from './support/harness';

let h: Harness;
let admin: TestUser;

beforeAll(async () => {
  h = await startHarness();
  admin = await h.user('smokeAdmin', { groups: ['admin'] });
});

afterAll(async () => {
  await h.close();
});

describe('gateway smoke test', () => {
  it('passes every check against the local API', async () => {
    const checks = await runGatewaySmoke(h.call, admin.token, 'local');
    expect(checks.length).toBeGreaterThanOrEqual(13);
    expect(checks.filter((c) => c.actual !== c.expected)).toEqual([]);
    // One test runs every check in sequence: about 18 s on CI's DynamoDB Local, against the 20 s default there.
  }, 60_000);
});
