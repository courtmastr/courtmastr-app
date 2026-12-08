// @vitest-environment node
// Partner sandbox and usage counters (#232): the one-step sandbox builds an org a partner key can use at once, and
// every partner request lands on the credential's daily usage counter (429s counted separately).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPartnerSandbox, SANDBOX_SYSTEM, type PartnerSandbox } from '../dev/partner-sandbox';
import { startHarness, uuid, type Harness, type TestUser } from './support/harness';

let h: Harness;
let admin: TestUser;
let sandbox: PartnerSandbox;

beforeAll(async () => {
  h = await startHarness({ partnerRateLimit: { key: 'partner', limit: 5, windowSeconds: 60 } });
  admin = await h.user('sandboxAdmin', { groups: ['admin'] });
  sandbox = await createPartnerSandbox(
    <T>(method: string, path: string, body?: unknown) => h.call<T>(method, path, { token: admin.token, body, headers: { 'idempotency-key': uuid() } }),
    { label: 'test' },
  );
  // The partner limit is a fixed 60 s window on the clock. Start the partner calls just inside a fresh window so a
  // minute boundary can't reset the counter mid-test (it made the quota assertion flaky).
  const intoWindowMs = h.clock.now().getTime() % 60_000;
  h.clock.advance((60_000 - intoWindowMs + 100) / 1000);
});

afterAll(async () => {
  await h.close();
});

describe('partner sandbox', () => {
  it('creates the org, demo event, courts, members, roster and two keys in one step', () => {
    expect(sandbox.courtIds).toHaveLength(4);
    expect(sandbox.playerIds).toHaveLength(16);
    expect(sandbox.registrationIds).toHaveLength(12);
    expect(sandbox.writeKey.token).toMatch(/^cmk_test_/);
    expect(sandbox.readKey.token).toMatch(/^cmk_test_/);
  });

  it('hands the partner a key that works immediately against the demo data', async () => {
    const found = await h.call<{ entityId: string }>('GET', `/v1/orgs/${sandbox.orgId}/external-refs/tournament/${SANDBOX_SYSTEM}/event-1`, { token: sandbox.readKey.token });
    expect(found.status).toBe(200);
    expect(found.body.entityId).toBe(sandbox.tournamentId);
    const regs = await h.call<{ items: unknown[] }>('GET', `/v1/tournaments/${sandbox.tournamentId}/registrations`, { token: sandbox.readKey.token });
    expect(regs.body.items).toHaveLength(12);
  });
});

describe('usage counters', () => {
  it('counts requests and throttled requests per credential per day, without touching other callers', async () => {
    const path = `/v1/tournaments/${sandbox.tournamentId}`;
    // The read key made 2 requests above; 3 more fill the quota of 5, the next 2 are 429.
    const statuses: number[] = [];
    for (let i = 0; i < 5; i += 1) statuses.push((await h.call('GET', path, { token: sandbox.readKey.token })).status);
    expect(statuses).toEqual([200, 200, 200, 429, 429]);
    // The write key and the org admin are unaffected by the read key's quota.
    expect((await h.call('GET', path, { token: sandbox.writeKey.token })).status).toBe(200);
    expect((await h.call('GET', path, { token: admin.token })).status).toBe(200);

    const usage = await h.call<{ totals: { requests: number; throttled: number }; days: { date: string; requests: number }[] }>(
      'GET',
      `/v1/orgs/${sandbox.orgId}/partner-credentials/${sandbox.readKey.id}/usage?days=7`,
      { token: admin.token },
    );
    expect(usage.status).toBe(200);
    expect(usage.body.totals).toEqual({ requests: 5, throttled: 2 });
    expect(usage.body.days).toHaveLength(7);
    expect(usage.body.days[6].requests).toBe(5);
  });

  it('is for org admins only, and a partner key cannot read it', async () => {
    const path = `/v1/orgs/${sandbox.orgId}/partner-credentials/${sandbox.writeKey.id}/usage`;
    expect((await h.call('GET', path, { token: sandbox.writeKey.token })).status).toBe(401);
    const stranger = await h.user('usageStranger');
    expect((await h.call('GET', path, { token: stranger.token })).status).toBe(403);
    expect((await h.call('GET', `/v1/orgs/${sandbox.orgId}/partner-credentials/nope/usage`, { token: admin.token })).status).toBe(404);
  });
});
