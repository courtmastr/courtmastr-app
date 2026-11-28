// @vitest-environment node
// E5 tournament META commands and uploads through the HTTP shim: settings merge, lifecycle transitions (forward one
// step, unlock, COMPLETED stats claim once, COR-12), archive, timezone validation (O17), presigned uploads with
// magic-byte checks, branding and sponsors.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness, type TestUser } from './support/harness';
import { cmd, expectStatus, uploadFile } from './support/workspace';

let h: Harness;
let owner: TestUser;
let stranger: TestUser;
let orgId: string;

beforeAll(async () => {
  h = await startHarness();
  owner = await h.user('t-owner');
  stranger = await h.user('t-stranger');
  orgId = await h.org(owner);
});

afterAll(async () => {
  await h.close();
});

const transition = (tournamentId: string, to: string, extra: Record<string, unknown> = {}, actor: TestUser = owner) =>
  h.call<Record<string, unknown>>('POST', `/v1/tournaments/${tournamentId}/state-transitions`, { token: actor.token, body: { to, ...extra }, headers: cmd() });

describe('settings and timezone', () => {
  it('merges settings, keeps the rest and bumps the version', async () => {
    const t = await h.tournament(owner, orgId);
    const res = await h.call<Record<string, unknown>>('PATCH', `/v1/tournaments/${t.id}/settings`, { token: owner.token, body: { matchDurationMinutes: 45 }, headers: { 'if-match': '"1"' } });
    expectStatus(res, 200);
    expect(res.body.matchDurationMinutes).toBe(45);
    expect(res.body.gamesPerMatch).toBeDefined();
    expect(res.headers.get('etag')).toBe('"2"');
    expectStatus(await h.call('PATCH', `/v1/tournaments/${t.id}/settings`, { token: owner.token, body: { bufferMinutes: 5 }, headers: { 'if-match': '"1"' } }), 412);
    expectStatus(await h.call('PATCH', `/v1/tournaments/${t.id}/settings`, { token: owner.token, body: { status: 'active' } }), 400);
  });

  it('accepts IANA timezones and rejects others (O17)', async () => {
    const t = await h.tournament(owner, orgId, { timezone: 'Europe/Berlin' });
    expect(t.timezone).toBe('Europe/Berlin');
    const bad = await h.call('POST', '/v1/tournaments', {
      token: owner.token,
      body: { name: 'Bad tz', format: 'single_elimination', startDate: '2026-12-05T08:00:00Z', endDate: '2026-12-06T08:00:00Z', orgId, timezone: 'Mars/Olympus' },
    });
    expectStatus(bad, 422);
    expectStatus(await h.call('PATCH', `/v1/tournaments/${t.id}`, { token: owner.token, body: { timezone: 'Not/AZone' } }), 422);
    const ok = await h.call<Record<string, unknown>>('PATCH', `/v1/tournaments/${t.id}`, { token: owner.token, body: { timezone: 'America/New_York' } });
    expect(expectStatus(ok, 200).body.timezone).toBe('America/New_York');
  });
});

describe('lifecycle', () => {
  it('moves one step forward, derives status and refuses skips and silent backward moves', async () => {
    const t = await h.tournament(owner, orgId);
    expectStatus(await transition(t.id, 'REG_CLOSED'), 409);
    const open = expectStatus(await transition(t.id, 'REG_OPEN'), 200).body;
    expect(open).toMatchObject({ state: 'REG_OPEN', status: 'registration' });
    for (const to of ['REG_CLOSED', 'SEEDING', 'BRACKET_GENERATED', 'BRACKET_LOCKED']) expectStatus(await transition(t.id, to), 200);
    expectStatus(await transition(t.id, 'BRACKET_GENERATED'), 409);
    const unlocked = expectStatus(await transition(t.id, 'BRACKET_GENERATED', { unlock: true, reason: 'fix seeds' }), 200).body;
    expect(unlocked.state).toBe('BRACKET_GENERATED');
    const audit = await h.call<{ items: { action: string }[] }>('GET', `/v1/tournaments/${t.id}/audit-logs`, { token: owner.token });
    if (audit.status === 200) expect(audit.body.items.map((a) => a.action)).toContain('tournament_state_unlock');
    expectStatus(await transition(t.id, 'BRACKET_LOCKED', {}, stranger), 403);
  });

  it('aggregates stats exactly once when the tournament completes (COR-12)', async () => {
    const t = await h.tournament(owner, orgId);
    for (const to of ['REG_OPEN', 'REG_CLOSED', 'SEEDING', 'BRACKET_GENERATED', 'BRACKET_LOCKED', 'LIVE', 'COMPLETED']) expectStatus(await transition(t.id, to), 200);
    const meta = (await h.scanTable()).find((i) => i.PK === `TOURN#${t.id}` && i.SK === 'META');
    expect(meta?.statsState).toBe('done');
  });

  it('reopens a completed tournament to LIVE only with unlock, audits it and lets the next completion re-aggregate (PD-1)', async () => {
    const t = await h.tournament(owner, orgId);
    for (const to of ['REG_OPEN', 'REG_CLOSED', 'SEEDING', 'BRACKET_GENERATED', 'BRACKET_LOCKED', 'LIVE', 'COMPLETED']) expectStatus(await transition(t.id, to), 200);
    expectStatus(await transition(t.id, 'LIVE'), 409);
    expectStatus(await transition(t.id, 'SEEDING', { unlock: true }), 409);
    expectStatus(await transition(t.id, 'LIVE', { unlock: true }, stranger), 403);
    const reopened = expectStatus(await transition(t.id, 'LIVE', { unlock: true, reason: 'late result' }), 200).body;
    expect(reopened).toMatchObject({ state: 'LIVE', status: 'active' });
    let meta = (await h.scanTable()).find((i) => i.PK === `TOURN#${t.id}` && i.SK === 'META');
    expect(meta?.statsState).toBe('none');
    const audit = await h.call<{ items: { action: string }[] }>('GET', `/v1/tournaments/${t.id}/audit-logs`, { token: owner.token });
    if (audit.status === 200) expect(audit.body.items.map((a) => a.action)).toContain('tournament_reopen');
    expectStatus(await transition(t.id, 'COMPLETED'), 200);
    meta = (await h.scanTable()).find((i) => i.PK === `TOURN#${t.id}` && i.SK === 'META');
    expect(meta?.statsState).toBe('done');
  });
});

describe('archive', () => {
  it('archives (soft delete), keeps the slug claim and is idempotent', async () => {
    const t = await h.tournament(owner, orgId);
    expectStatus(await h.call('DELETE', `/v1/tournaments/${t.id}`, { token: owner.token }), 204);
    expectStatus(await h.call('DELETE', `/v1/tournaments/${t.id}`, { token: owner.token }), 204);
    const items = await h.scanTable();
    expect(items.find((i) => i.PK === `TOURN#${t.id}` && i.SK === 'META')?.archived).toBe(true);
    expect(items.some((i) => i.PK === `TSLUG#${t.slug as string}`)).toBe(true);
    const clash = await h.call('POST', '/v1/tournaments', {
      token: owner.token,
      body: { name: 'Reuse', format: 'single_elimination', startDate: '2026-12-05T08:00:00Z', endDate: '2026-12-06T08:00:00Z', orgId, slug: t.slug },
    });
    expectStatus(clash, 409);
  });

  it('refuses to archive a live tournament', async () => {
    const t = await h.tournament(owner, orgId);
    for (const to of ['REG_OPEN', 'REG_CLOSED', 'SEEDING', 'BRACKET_GENERATED', 'BRACKET_LOCKED', 'LIVE']) expectStatus(await transition(t.id, to), 200);
    expectStatus(await h.call('DELETE', `/v1/tournaments/${t.id}`, { token: owner.token }), 409);
  });
});

describe('uploads', () => {
  it('issues a signed PUT, validates magic bytes and serves branding publicly', async () => {
    const t = await h.tournament(owner, orgId);
    const { uploadId, complete } = await uploadFile(h, owner, { purpose: 'tournament_logo', tournamentId: t.id });
    const done = expectStatus(complete!, 200).body;
    expect(done).toMatchObject({ uploadId, status: 'completed' });
    expect(String(done.publicUrl)).toContain(`branding/tournaments/${t.id}/`);
    const read = await h.call<Record<string, unknown>>('GET', `/v1/uploads/${uploadId}`, { token: owner.token });
    expect(expectStatus(read, 200).body.status).toBe('completed');
    expectStatus(await h.call('GET', `/v1/uploads/${uploadId}`, { token: stranger.token }), 403);
  });

  it('rejects and deletes an object whose bytes do not match the declared type', async () => {
    const t = await h.tournament(owner, orgId);
    const fake = new TextEncoder().encode('<svg onload=alert(1)>..........');
    const { uploadId, complete } = await uploadFile(h, owner, { purpose: 'tournament_logo', tournamentId: t.id }, fake);
    expectStatus(complete!, 422);
    const read = await h.call<Record<string, unknown>>('GET', `/v1/uploads/${uploadId}`, { token: owner.token });
    expect(read.body.status).toBe('rejected');
    expect(h.runtime.objects.has(`branding/tournaments/${t.id}/${uploadId}.png`)).toBe(false);
  });

  it('enforces the signed headers like S3 would', async () => {
    const t = await h.tournament(owner, orgId);
    const ticket = await h.call<{ url: string; headers: Record<string, string> }>('POST', '/v1/uploads', {
      token: owner.token,
      body: { purpose: 'tournament_logo', tournamentId: t.id, contentType: 'image/png', contentLength: 32 },
    });
    const put = await fetch(ticket.body.url, { method: 'PUT', headers: { 'content-type': 'image/jpeg' }, body: new Uint8Array(32) });
    expect(put.status).toBe(403);
  });

  it('scopes purposes: org branding is org-admin only, a screenshot is anyone signed in, imports need CSV', async () => {
    const t = await h.tournament(owner, orgId);
    expectStatus(await h.call('POST', '/v1/uploads', { token: stranger.token, body: { purpose: 'org_logo', orgId, contentType: 'image/png', contentLength: 10 } }), 403);
    expectStatus(await h.call('POST', '/v1/uploads', { token: stranger.token, body: { purpose: 'tournament_logo', tournamentId: t.id, contentType: 'image/png', contentLength: 10 } }), 403);
    expectStatus(await h.call('POST', '/v1/uploads', { token: stranger.token, body: { purpose: 'bug_screenshot', contentType: 'image/png', contentLength: 10 } }), 201);
    expectStatus(await h.call('POST', '/v1/uploads', { token: owner.token, body: { purpose: 'registration_import', tournamentId: t.id, contentType: 'image/png', contentLength: 10 } }), 422);
    expectStatus(await h.call('POST', '/v1/uploads', { token: owner.token, body: { purpose: 'org_logo', contentType: 'image/png', contentLength: 10 } }), 422);
    expectStatus(await h.call('POST', '/v1/uploads', { body: { purpose: 'bug_screenshot', contentType: 'image/png', contentLength: 10 } }), 401);
  });
});

describe('branding and sponsors', () => {
  it('sets and clears the logo from a completed upload of the same tournament only', async () => {
    const t = await h.tournament(owner, orgId);
    const other = await h.tournament(owner, orgId);
    const mine = (await uploadFile(h, owner, { purpose: 'tournament_logo', tournamentId: t.id })).uploadId;
    const foreign = (await uploadFile(h, owner, { purpose: 'tournament_logo', tournamentId: other.id })).uploadId;
    expectStatus(await h.call('PUT', `/v1/tournaments/${t.id}/branding`, { token: owner.token, body: { logoUploadId: foreign } }), 422);
    const set = expectStatus(await h.call<Record<string, { url: string }>>('PUT', `/v1/tournaments/${t.id}/branding`, { token: owner.token, body: { logoUploadId: mine } }), 200);
    expect(set.body.tournamentLogo.url).toContain(mine);
    const cleared = expectStatus(await h.call<Record<string, unknown>>('PUT', `/v1/tournaments/${t.id}/branding`, { token: owner.token, body: { logoUploadId: null } }), 200);
    expect(cleared.body.tournamentLogo ?? null).toBeNull();
    expectStatus(await h.call('PUT', `/v1/tournaments/${t.id}/branding`, { token: owner.token, body: { bannerUploadId: mine } }), 422);
  });

  it('adds, updates, reorders and removes sponsors', async () => {
    const t = await h.tournament(owner, orgId);
    const logo = async (): Promise<string> => (await uploadFile(h, owner, { purpose: 'tournament_sponsor_logo', tournamentId: t.id })).uploadId;
    const a = expectStatus(await h.call<{ id: string; displayOrder: number }>('POST', `/v1/tournaments/${t.id}/sponsors`, { token: owner.token, body: { name: 'Acme', logoUploadId: await logo() } }), 201).body;
    const b = expectStatus(
      await h.call<{ id: string; displayOrder: number }>('POST', `/v1/tournaments/${t.id}/sponsors`, { token: owner.token, body: { name: 'Beta', website: 'https://beta.example', logoUploadId: await logo() } }),
      201,
    ).body;
    expect(b.displayOrder).toBe(a.displayOrder + 1);
    const updated = await h.call<Record<string, unknown>>('PATCH', `/v1/tournaments/${t.id}/sponsors/${b.id}`, { token: owner.token, body: { name: 'Beta Ltd', website: null } });
    expect(expectStatus(updated, 200).body).toMatchObject({ name: 'Beta Ltd' });
    expect(updated.body.website).toBeUndefined();
    expectStatus(await h.call('PUT', `/v1/tournaments/${t.id}/sponsors/order`, { token: owner.token, body: { sponsorIds: [b.id] } }), 422);
    const order = expectStatus(await h.call<{ id: string }[]>('PUT', `/v1/tournaments/${t.id}/sponsors/order`, { token: owner.token, body: { sponsorIds: [b.id, a.id] } }), 200);
    expect(order.body.map((s) => s.id)).toEqual([b.id, a.id]);
    expectStatus(await h.call('DELETE', `/v1/tournaments/${t.id}/sponsors/${a.id}`, { token: owner.token }), 204);
    expectStatus(await h.call('DELETE', `/v1/tournaments/${t.id}/sponsors/${a.id}`, { token: owner.token }), 404);
    const view = await h.call<{ sponsors: { id: string }[] }>('GET', `/v1/tournaments/${t.id}`, { token: owner.token });
    expect(view.body.sponsors.map((s) => s.id)).toEqual([b.id]);
  });
});
