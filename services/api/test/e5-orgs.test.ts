// @vitest-environment node
// E5 organizations through the HTTP shim: create with the slug claim (SEC-10: no hijack, one of two racing claims
// wins), profile allow-list (closed body), slug change, branding and sponsors from uploads, suspension (platform
// admin only, audited), and the org lists and dashboard (no contact data in the player list, SEC-09).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness, type TestUser } from './support/harness';
import { cmd, createCategory, createPlayer, expectStatus, register, uploadFile } from './support/workspace';
import { keys } from '../src/data/keys';
import { writeOrgPlayerIndex } from '../src/workspace/org-player-index';

interface Org {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly version: number;
  readonly logoUrl?: string | null;
  readonly bannerUrl?: string | null;
  readonly suspended?: boolean;
  readonly sponsors?: { id: string; name: string; displayOrder: number }[];
  readonly [extra: string]: unknown;
}

let h: Harness;
let admin: TestUser;
let orgAdmin: TestUser;
let stranger: TestUser;

beforeAll(async () => {
  h = await startHarness();
  admin = await h.user('o-platform', { groups: ['admin'] });
  orgAdmin = await h.user('o-admin');
  stranger = await h.user('o-stranger');
});

afterAll(async () => {
  await h.close();
});

const slugOf = (name: string): string => `${h.prefix}-${name}`.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 60);

const createOrg = async (name: string, initialAdmin: TestUser = orgAdmin): Promise<Org> => {
  const res = await h.call<Org>('POST', '/v1/orgs', { token: admin.token, body: { name, slug: slugOf(name), initialAdminUserId: initialAdmin.id, timezone: 'America/Chicago' } });
  return expectStatus(res, 201).body;
};

describe('create and slug claims (SEC-10)', () => {
  it('creates an org with its first admin and refuses a taken slug', async () => {
    const org = await createOrg('Alpha Club');
    expect(org).toMatchObject({ name: 'Alpha Club', slug: slugOf('Alpha Club'), timezone: 'America/Chicago', suspended: false, version: 1 });
    expect(org).not.toHaveProperty('adminCount');
    const members = await h.call<{ items: { uid: string; role: string }[] }>('GET', `/v1/orgs/${org.id}/members`, { token: orgAdmin.token });
    expect(expectStatus(members, 200).body.items).toEqual([expect.objectContaining({ uid: orgAdmin.id, role: 'admin' })]);
    expectStatus(await h.call('POST', '/v1/orgs', { token: admin.token, body: { name: 'Copy', slug: org.slug } }), 409);
    expectStatus(await h.call('POST', '/v1/orgs', { token: orgAdmin.token, body: { name: 'Mine', slug: slugOf('mine') } }), 403);
    expectStatus(await h.call('POST', '/v1/orgs', { token: admin.token, body: { name: 'Bad tz', slug: slugOf('badtz'), timezone: 'Mars/Base' } }), 422);
    expectStatus(await h.call('POST', '/v1/orgs', { token: admin.token, body: { name: 'Ghost admin', slug: slugOf('ghost'), initialAdminUserId: 'no-such-user' } }), 422);
    const audit = (await h.scanTable()).filter((i) => i.PK === `ORG#${org.id}#LOG`).map((i) => i.action);
    expect(audit).toContain('org_create');
  });

  it('lets exactly one of two concurrent creates claim a slug', async () => {
    const slug = slugOf('race');
    const results = await Promise.all(['Race A', 'Race B'].map((name) => h.call('POST', '/v1/orgs', { token: admin.token, body: { name, slug } })));
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const claims = (await h.scanTable()).filter((i) => i.PK === `OSLUG#${slug}`);
    expect(claims).toHaveLength(1);
    expect((await h.scanTable()).filter((i) => i.type === 'Org' && i.slug === slug)).toHaveLength(1);
  });

  it('changes the slug: the old one is released, a taken one is refused, and of two racing changes one wins', async () => {
    const a = await createOrg('Slug A');
    const b = await createOrg('Slug B');
    const availability = (slug: string) => h.call<{ available: boolean }>('GET', `/v1/orgs/slug-availability?slug=${slug}`, { token: orgAdmin.token });
    expect((await availability(a.slug)).body.available).toBe(false);
    expectStatus(await h.call('PUT', `/v1/orgs/${a.id}/slug`, { token: orgAdmin.token, body: { slug: b.slug } }), 409);
    const fresh = slugOf('slug-a2');
    expect((await availability(fresh)).body.available).toBe(true);
    const moved = await h.call<Org>('PUT', `/v1/orgs/${a.id}/slug`, { token: orgAdmin.token, body: { slug: fresh } });
    expect(expectStatus(moved, 200).body.slug).toBe(fresh);
    expect((await availability(a.slug)).body.available).toBe(true);
    expect((await h.scanTable()).find((i) => i.PK === `OSLUG#${fresh}`)).toMatchObject({ orgId: a.id });
    // The old slug of A is free again; A and B race for it.
    const contested = a.slug;
    const race = await Promise.all([b.id, (await createOrg('Slug C')).id].map((id) => h.call('PUT', `/v1/orgs/${id}/slug`, { token: orgAdmin.token, body: { slug: contested } })));
    expect(race.map((r) => r.status).sort()).toEqual([200, 409]);
    // Another org's admin cannot move this org's slug (no hijack through the org route).
    const outsider = await h.user('o-outsider');
    const other = await createOrg('Outsider Org', outsider);
    expectStatus(await h.call('PUT', `/v1/orgs/${a.id}/slug`, { token: outsider.token, body: { slug: slugOf('stolen') } }), 403);
    expect(other.slug).toBe(slugOf('Outsider Org'));
  });
});

describe('profile, branding and sponsors', () => {
  it('updates allow-listed fields with If-Match and refuses everything else', async () => {
    const org = await createOrg('Profile Org');
    const path = `/v1/orgs/${org.id}`;
    const updated = await h.call<Org>('PATCH', path, { token: orgAdmin.token, body: { about: 'Since 1990', foundedYear: 1990, contactEmail: 'Desk@Example.test' }, headers: { 'if-match': '"1"' } });
    expect(expectStatus(updated, 200).body).toMatchObject({ about: 'Since 1990', foundedYear: 1990, contactEmail: 'desk@example.test', version: 2 });
    expect(updated.headers.get('etag')).toBe('"2"');
    expectStatus(await h.call('PATCH', path, { token: orgAdmin.token, body: { about: 'stale' }, headers: { 'if-match': '"1"' } }), 412);
    for (const forged of [{ slug: 'forged' }, { suspended: true }, { adminCount: 9 }, { sponsors: [] }]) {
      expectStatus(await h.call('PATCH', path, { token: orgAdmin.token, body: forged }), 400);
    }
    expectStatus(await h.call('PATCH', path, { token: orgAdmin.token, body: { timezone: 'Not/AZone' } }), 422);
    expectStatus(await h.call('PATCH', path, { token: stranger.token, body: { about: 'x' } }), 403);
    expect(expectStatus(await h.call<Org>('GET', path, { token: orgAdmin.token }), 200).body.about).toBe('Since 1990');
  });

  it('sets the logo and banner from this org uploads only, and manages sponsors', async () => {
    const org = await createOrg('Brand Org');
    const other = await createOrg('Other Brand Org');
    const logo = await uploadFile(h, orgAdmin, { purpose: 'org_logo', orgId: org.id, contentType: 'image/png', contentLength: 32 });
    const banner = await uploadFile(h, orgAdmin, { purpose: 'org_banner', orgId: org.id, contentType: 'image/png', contentLength: 32 });
    const foreign = await uploadFile(h, orgAdmin, { purpose: 'org_logo', orgId: other.id, contentType: 'image/png', contentLength: 32 });
    expectStatus(await h.call('PUT', `/v1/orgs/${org.id}/branding`, { token: orgAdmin.token, body: { logoUploadId: foreign.uploadId } }), 422);
    expectStatus(await h.call('PUT', `/v1/orgs/${org.id}/branding`, { token: orgAdmin.token, body: { logoUploadId: banner.uploadId } }), 422);
    const branded = await h.call<Org>('PUT', `/v1/orgs/${org.id}/branding`, { token: orgAdmin.token, body: { logoUploadId: logo.uploadId, bannerUploadId: banner.uploadId } });
    expect(expectStatus(branded, 200).body.logoUrl).toMatch(/^https?:\/\/.+branding\/orgs\//);
    expect(branded.body.bannerUrl).toMatch(/branding\/orgs\//);
    // The dev runner serves public assets from its in-memory bucket, at the listener's origin (like CloudFront).
    const asset = await fetch(String(branded.body.logoUrl));
    expect(asset.status).toBe(200);
    expect(asset.headers.get('content-type')).toBe('image/png');
    expect((await asset.arrayBuffer()).byteLength).toBe(32);
    expect((await fetch(`${h.server.url}/__dev/objects/branding/orgs/${org.id}/missing.png`)).status).toBe(403);
    const cleared = await h.call<Org>('PUT', `/v1/orgs/${org.id}/branding`, { token: orgAdmin.token, body: { bannerUploadId: null } });
    expect(expectStatus(cleared, 200).body).toMatchObject({ bannerUrl: null, logoUrl: branded.body.logoUrl });

    const sponsorLogo = async (): Promise<string> => (await uploadFile(h, orgAdmin, { purpose: 'org_sponsor_logo', orgId: org.id, contentType: 'image/png', contentLength: 32 })).uploadId;
    const base = `/v1/orgs/${org.id}/sponsors`;
    const one = expectStatus(await h.call<{ id: string; displayOrder: number }>('POST', base, { token: orgAdmin.token, body: { name: 'One', logoUploadId: await sponsorLogo() } }), 201).body;
    const two = expectStatus(await h.call<{ id: string; displayOrder: number }>('POST', base, { token: orgAdmin.token, body: { name: 'Two', logoUploadId: await sponsorLogo(), website: 'https://two.example.test' } }), 201).body;
    expect([one.displayOrder, two.displayOrder]).toEqual([0, 1]);
    expectStatus(await h.call('POST', base, { token: orgAdmin.token, body: { name: 'Bad', logoUploadId: logo.uploadId } }), 422);
    expect(expectStatus(await h.call<{ name: string }>('PATCH', `${base}/${one.id}`, { token: orgAdmin.token, body: { name: 'Uno' } }), 200).body.name).toBe('Uno');
    const reordered = await h.call<{ id: string }[]>('PUT', `${base}/order`, { token: orgAdmin.token, body: { sponsorIds: [two.id, one.id] } });
    expect(expectStatus(reordered, 200).body.map((s) => s.id)).toEqual([two.id, one.id]);
    expectStatus(await h.call('PUT', `${base}/order`, { token: orgAdmin.token, body: { sponsorIds: [two.id] } }), 422);
    expectStatus(await h.call('DELETE', `${base}/${one.id}`, { token: orgAdmin.token }), 204);
    expectStatus(await h.call('DELETE', `${base}/${one.id}`, { token: orgAdmin.token }), 404);
    const after = expectStatus(await h.call<Org>('GET', `/v1/orgs/${org.id}`, { token: orgAdmin.token }), 200).body;
    expect(after.sponsors?.map((s) => s.name)).toEqual(['Two']);
  });
});

describe('suspension and lists', () => {
  it('lets only platform admins suspend and lift a suspension, idempotently and audited', async () => {
    const org = await createOrg('Suspend Org');
    expectStatus(await h.call('PUT', `/v1/orgs/${org.id}/suspension`, { token: orgAdmin.token, body: { reason: 'billing' } }), 403);
    const suspended = await h.call<Org>('PUT', `/v1/orgs/${org.id}/suspension`, { token: admin.token, body: { reason: 'billing overdue' } });
    expect(expectStatus(suspended, 200).body).toMatchObject({ suspended: true, suspendedBy: admin.id });
    expectStatus(await h.call('PUT', `/v1/orgs/${org.id}/suspension`, { token: admin.token, body: { reason: 'again' } }), 200);
    const listed = await h.call<{ items: Org[] }>('GET', '/v1/orgs?suspended=true&limit=100', { token: admin.token });
    expect(expectStatus(listed, 200).body.items.map((o) => o.id)).toContain(org.id);
    expectStatus(await h.call('GET', '/v1/orgs', { token: orgAdmin.token }), 403);
    const lifted = await h.call<Org>('DELETE', `/v1/orgs/${org.id}/suspension`, { token: admin.token });
    expect(expectStatus(lifted, 200).body.suspended).toBe(false);
    expect(lifted.body).not.toHaveProperty('suspendedAt');
    const actions = (await h.scanTable()).filter((i) => i.PK === `ORG#${org.id}#LOG`).map((i) => i.action);
    expect(actions.filter((a) => a === 'org_suspend')).toHaveLength(1);
    expect(actions).toContain('org_unsuspend');
    const search = await h.call<{ items: Org[] }>('GET', `/v1/orgs?q=suspend%20org&limit=100`, { token: admin.token });
    expect(search.body.items.map((o) => o.id)).toEqual([org.id]);
  });

  it('makes a suspended org read-only for its staff until the suspension is lifted', async () => {
    const org = await createOrg('Readonly Org');
    const base = `/v1/orgs/${org.id}`;
    expectStatus(await h.call('PUT', `${base}/suspension`, { token: admin.token, body: { reason: 'billing overdue' } }), 200);

    expectStatus(await h.call<Org>('GET', base, { token: orgAdmin.token }), 200);
    const member = { userId: stranger.id, role: 'organizer' };
    const refused = await h.call<{ code: string }>('POST', `${base}/members`, { token: orgAdmin.token, body: member });
    expect(expectStatus(refused, 403).body.code).toBe('ORG_SUSPENDED');
    // The platform admin can still repair the org.
    expectStatus(await h.call('POST', `${base}/members`, { token: admin.token, body: member }), 201);
    // Creating a tournament in the org is a write too.
    const created = await h.call<{ code: string }>('POST', '/v1/tournaments', {
       token: orgAdmin.token, body: { orgId: org.id, name: 'Blocked Open', format: 'round_robin', startDate: '2026-12-10T09:00:00Z', endDate: '2026-12-11T18:00:00Z' } });
    expect(expectStatus(created, 403).body.code).toBe('ORG_SUSPENDED');
    // A member can still leave; removing someone else stays blocked.
    const other = await h.call<{ code: string }>('DELETE', `${base}/members/${orgAdmin.id}`, { token: stranger.token });
    expect(other.status).toBe(403);
    expectStatus(await h.call('DELETE', `${base}/members/${stranger.id}`, { token: stranger.token }), 204);
    expectStatus(await h.call('POST', `${base}/members`, { token: admin.token, body: member }), 201);

    expectStatus(await h.call('DELETE', `${base}/suspension`, { token: admin.token }), 200);
    expectStatus(await h.call('DELETE', `${base}/members/${stranger.id}`, { token: orgAdmin.token }), 204);
  });

  it('lists the org tournaments and players (names only) and counts the dashboard', async () => {
    const org = await createOrg('Lists Org');
    const organizer = await h.user('o-organizer');
    expectStatus(await h.call('POST', `/v1/orgs/${org.id}/members`, { token: orgAdmin.token, body: { userId: organizer.id, role: 'organizer' } }), 201);
    const t1 = await h.tournament(orgAdmin, org.id, { name: 'Lists One' });
    const t2 = await h.tournament(orgAdmin, org.id, { name: 'Lists Two', settings: { requireApproval: true } });
    const tournaments = await h.call<{ items: { id: string }[] }>('GET', `/v1/orgs/${org.id}/tournaments`, { token: organizer.token });
    expect(expectStatus(tournaments, 200).body.items.map((t) => t.id).sort()).toEqual([t1.id, t2.id].sort());
    const categoryId = await createCategory(h, orgAdmin, t1.id);
    const withEmail = await h.call<{ id: string }>('POST', `/v1/tournaments/${t1.id}/players`, { token: orgAdmin.token, body: { firstName: 'Mail', lastName: 'Holder', email: 'mail.holder@example.test' } });
    await register(h, orgAdmin, t1.id, categoryId, expectStatus(withEmail, 201).body.id);
    await createPlayer(h, orgAdmin, t1.id, 'Unregistered');
    const c2 = await createCategory(h, orgAdmin, t2.id);
    const pendingPlayer = await createPlayer(h, orgAdmin, t2.id, 'Pending');
    expectStatus(await h.call('POST', `/v1/tournaments/${t2.id}/registrations`, { token: orgAdmin.token, body: { categoryId: c2, participantType: 'player', playerId: pendingPlayer } }), 201);
    // The same person (same email, so the same global identity) enters the second tournament too.
    const again = await h.call<{ id: string }>('POST', `/v1/tournaments/${t2.id}/players`, { token: orgAdmin.token, body: { firstName: 'Mail', lastName: 'Holder', email: 'mail.holder@example.test' } });
    await register(h, orgAdmin, t2.id, c2, expectStatus(again, 201).body.id);
    // A third tournament the same person withdrew from lists them but is not an entry.
    const t3 = await h.tournament(orgAdmin, org.id, { name: 'Lists Three' });
    const c3 = await createCategory(h, orgAdmin, t3.id);
    const third = await h.call<{ id: string }>('POST', `/v1/tournaments/${t3.id}/players`, { token: orgAdmin.token, body: { firstName: 'Mail', lastName: 'Holder', email: 'mail.holder@example.test' } });
    const withdrawn = await register(h, orgAdmin, t3.id, c3, expectStatus(third, 201).body.id);
    expectStatus(await h.call('POST', `/v1/tournaments/${t3.id}/registrations/${withdrawn}/withdraw`, { token: orgAdmin.token, body: { reason: 'injury' }, headers: cmd() }), 200);
    const players = await h.call<{ items: Record<string, unknown>[] }>('GET', `/v1/orgs/${org.id}/players`, { token: organizer.token });
    const items = expectStatus(players, 200).body.items;
    expect(items.map((p) => p.lastName).sort()).toEqual(['Holder', 'Test']);
    // Entries count the org's tournaments each person entered.
    expect(Object.fromEntries(items.map((p) => [p.lastName, p.tournamentsEntered]))).toEqual({ Holder: 2, Test: 1 });
    expect(JSON.stringify(items)).not.toContain('example.test');
    // One large page (the Players screen asks for 2000) gives the same list; past the cap is refused.
    const big = await h.call<{ items: Record<string, unknown>[] }>('GET', `/v1/orgs/${org.id}/players?limit=2000`, { token: organizer.token });
    expect(expectStatus(big, 200).body.items).toEqual(items);
    expectStatus(await h.call('GET', `/v1/orgs/${org.id}/players?limit=2001`, { token: organizer.token }), 400);
    expect(items.find((p) => p.lastName === 'Holder')).toMatchObject({ identityStatus: expect.any(String) });
    const dashboard = await h.call<{ pendingRegistrations: number; activeTournaments: number; recentActivities: unknown[] }>('GET', `/v1/orgs/${org.id}/dashboard`, { token: organizer.token });
    expect(expectStatus(dashboard, 200).body).toMatchObject({ orgId: org.id, pendingRegistrations: 1, activeTournaments: 0, recentActivities: [] });
    expectStatus(await h.call('GET', `/v1/orgs/${org.id}/players`, { token: stranger.token }), 403);
  });

  it('lists every org\'s players in one platform admin call, tagged with their orgs, and reports a failing org', async () => {
    const orgA = await createOrg('All Players A');
    const orgB = await createOrg('All Players B');
    const orgC = await createOrg('All Players C');
    const tA = await h.tournament(orgAdmin, orgA.id, { name: 'All A' });
    const tB = await h.tournament(orgAdmin, orgB.id, { name: 'All B' });
    const tC = await h.tournament(orgAdmin, orgC.id, { name: 'All C' });
    const email = `${h.prefix}.shared@example.test`.toLowerCase();
    for (const t of [tA, tB]) {
      const categoryId = await createCategory(h, orgAdmin, t.id);
      const shared = await h.call<{ id: string }>('POST', `/v1/tournaments/${t.id}/players`, { token: orgAdmin.token, body: { firstName: 'Both', lastName: 'Clubs', email } });
      await register(h, orgAdmin, t.id, categoryId, expectStatus(shared, 201).body.id);
    }
    const cCategory = await createCategory(h, orgAdmin, tC.id);
    await register(h, orgAdmin, tC.id, cCategory, await createPlayer(h, orgAdmin, tC.id, 'Lost'));

    type Row = { player: { id: string; lastName: string; tournamentsEntered: number }; orgIds: string[] };
    const mine = (rows: Row[]): Row[] => rows.filter((r) => r.orgIds.some((o) => [orgA.id, orgB.id, orgC.id].includes(o)));
    const all = expectStatus(await h.call<{ items: Row[]; failedOrgIds: string[] }>('GET', '/v1/admin/org-players', { token: admin.token }), 200).body;
    const both = mine(all.items).find((r) => r.player.lastName === 'Clubs');
    // One row per global identity across orgs; entries add up; both orgs are named.
    expect(both).toMatchObject({ player: { tournamentsEntered: 2 } });
    expect(both?.orgIds.slice().sort()).toEqual([orgA.id, orgB.id].sort());
    expect(mine(all.items).map((r) => r.player.lastName).sort()).toEqual(['Clubs', 'Test']);
    expect(all.failedOrgIds).toEqual([]);
    expect(JSON.stringify(all.items)).not.toContain('example.test');

    // An org that cannot be read is reported and left out; the rest still list.
    const repo = h.runtime.deps.repos.tournaments;
    const listByOrg = repo.listByOrg.bind(repo);
    repo.listByOrg = async (orgId: string) => (orgId === orgC.id ? Promise.reject(new Error('boom')) : listByOrg(orgId));
    try {
      const partial = expectStatus(await h.call<{ items: Row[]; failedOrgIds: string[] }>('GET', '/v1/admin/org-players', { token: admin.token }), 200).body;
      expect(partial.failedOrgIds).toEqual([orgC.id]);
      expect(mine(partial.items).map((r) => r.player.lastName)).toEqual(['Clubs']);
    } finally {
      repo.listByOrg = listByOrg;
    }

    // Paged: one row per page walks the same rows; past the cap is refused.
    const walked: Row[] = [];
    let cursor: string | null = null;
    do {
      const query: string = cursor ? `?limit=1&cursor=${cursor}` : '?limit=1';
      const page = expectStatus(await h.call<{ items: Row[]; nextCursor: string | null }>('GET', `/v1/admin/org-players${query}`, { token: admin.token }), 200).body;
      expect(page.items.length).toBeLessThanOrEqual(1);
      walked.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor);
    expect(walked.map((r) => r.player.id)).toEqual(all.items.map((r) => r.player.id));
    expectStatus(await h.call('GET', '/v1/admin/org-players?limit=5001', { token: admin.token }), 400);

    expectStatus(await h.call('GET', '/v1/admin/org-players', { token: orgAdmin.token }), 403);
  });

  it('reads the org player index: backfills a missing item, then serves projector writes from it', async () => {
    const org = await createOrg('Index Org');
    const t = await h.tournament(orgAdmin, org.id, { name: 'Index One' });
    const categoryId = await createCategory(h, orgAdmin, t.id);
    await register(h, orgAdmin, t.id, categoryId, await createPlayer(h, orgAdmin, t.id, 'Indexed'));
    const table = h.runtime.deps.table;
    const indexKey = keys.orgPlayerIndex(org.id, t.id);
    expect(await table.get(indexKey)).toBeUndefined();

    // First read: no item yet, so the tournament is read live and the item backfilled.
    const first = expectStatus(await h.call<{ items: { lastName: string; tournamentsEntered: number }[] }>('GET', `/v1/orgs/${org.id}/players`, { token: orgAdmin.token }), 200).body.items;
    expect(first.map((p) => [p.lastName, p.tournamentsEntered])).toEqual([['Test', 1]]);
    expect((await table.get(indexKey, { consistent: true }))?.entries).toEqual([expect.objectContaining({ l: 'Test', e: 1 })]);

    // A projector rewrite is what the next read serves (no roster reads).
    expect(await writeOrgPlayerIndex(table, org.id, t.id, [{ k: 'T#x', id: 'x', f: 'From', l: 'Index', e: 0 }], new Date().toISOString(), 5)).toBe(true);
    const second = expectStatus(await h.call<{ items: { lastName: string }[] }>('GET', `/v1/orgs/${org.id}/players`, { token: orgAdmin.token }), 200).body.items;
    expect(second.map((p) => p.lastName)).toEqual(['Index']);

    // An older rebuild (lower generation) never overwrites a newer roster.
    expect(await writeOrgPlayerIndex(table, org.id, t.id, [{ k: 'T#y', id: 'y', f: 'Old', l: 'Pass', e: 0 }], new Date().toISOString(), 4)).toBe(false);
    expect((await table.get(indexKey, { consistent: true }))?.entries).toEqual([expect.objectContaining({ l: 'Index' })]);

    // Too large to store: an oversize marker, and the handler reads that tournament live (and does not backfill over it).
    const huge = Array.from({ length: 5000 }, (_, i) => ({ k: `T#p${i}`, id: `p${i}`, f: 'X'.repeat(40), l: 'Y'.repeat(40), e: 1 as const }));
    expect(await writeOrgPlayerIndex(table, org.id, t.id, huge, new Date().toISOString(), 6)).toBe(true);
    expect(await table.get(indexKey, { consistent: true })).toMatchObject({ oversize: true, entries: [], generation: 6 });
    const third = expectStatus(await h.call<{ items: { lastName: string }[] }>('GET', `/v1/orgs/${org.id}/players`, { token: orgAdmin.token }), 200).body.items;
    expect(third.map((p) => p.lastName)).toEqual(['Test']);
    expect(await table.get(indexKey, { consistent: true })).toMatchObject({ oversize: true });
  });
});
