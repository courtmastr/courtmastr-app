// @vitest-environment node
// E5 feeds, announcements, reports and the public snapshot trigger through the HTTP shim: activity and audit feeds
// (newest first, filters, cursors; audit is organizer-only), live-ops alerts (server-set status), announcements
// (order kept by the server), the summary report and publishPublicSnapshot (SEC-11: the API only asks the projector).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness, type TestUser } from './support/harness';
import { cmd, completeWith, createCourt, expectStatus, generate, playable, workspace } from './support/workspace';

let h: Harness;
let owner: TestUser;
let scorekeeper: TestUser;
let checkin: TestUser;
let tournamentId: string;

beforeAll(async () => {
  h = await startHarness();
  owner = await h.user('f-owner');
  scorekeeper = await h.user('f-scorekeeper');
  checkin = await h.user('f-checkin');
  const orgId = await h.org(owner);
  tournamentId = (await h.tournament(owner, orgId, { settings: { gamesPerMatch: 3, pointsToWin: 5, mustWinBy: 2, maxPoints: 7 } })).id;
  expectStatus(await h.addMember(owner, tournamentId, scorekeeper, 'scorekeeper'), 201);
  expectStatus(await h.addMember(owner, tournamentId, checkin, 'checkin'), 201);
});

afterAll(async () => {
  await h.close();
});

const base = (): string => `/v1/tournaments/${tournamentId}`;

describe('activity and audit feeds', () => {
  it('lists activities and audit entries newest first, filters audit entries and pages with a cursor', async () => {
    const ws = await workspace(h, owner, tournamentId, 4);
    const bracket = await generate(h, owner, ws);
    for (const m of playable(bracket)) {
      h.clock.advance(60);
      expectStatus(await completeWith(h, owner, tournamentId, m, 'participant1', 5), 200);
    }
    const activities = await h.call<{ items: { type: string; createdAt: string }[] }>('GET', `${base()}/activities`, { token: checkin.token });
    const items = expectStatus(activities, 200).body.items;
    expect(items.length).toBeGreaterThanOrEqual(2);
    expect(items.every((a) => a.type === 'match_completed')).toBe(true);
    expect([...items].sort((a, b) => b.createdAt.localeCompare(a.createdAt))).toEqual(items);

    expectStatus(await h.call('GET', `${base()}/audit-logs`, { token: checkin.token }), 403);
    expectStatus(await h.call('GET', `${base()}/audit-logs`, { token: scorekeeper.token }), 403);
    const all = await h.call<{ items: { action: string; actorName: string }[]; nextCursor: string | null }>('GET', `${base()}/audit-logs?limit=100`, { token: owner.token });
    expect(expectStatus(all, 200).body.items.length).toBeGreaterThan(2);
    const completes = await h.call<{ items: { action: string; actorName: string }[] }>('GET', `${base()}/audit-logs?action=match.completed`, { token: owner.token });
    expect(completes.body.items.length).toBe(2);
    expect(completes.body.items.every((i) => i.action === 'match.completed' && i.actorName === 'f-owner')).toBe(true);
    const first = await h.call<{ items: { id: string }[]; nextCursor: string | null }>('GET', `${base()}/audit-logs?limit=2`, { token: owner.token });
    expect(first.body.items).toHaveLength(2);
    expect(first.body.nextCursor).toBeTypeOf('string');
    const second = await h.call<{ items: { id: string }[] }>('GET', `${base()}/audit-logs?limit=2&cursor=${first.body.nextCursor}`, { token: owner.token });
    expect(second.body.items.map((i) => i.id)).not.toContain(first.body.items[0].id);
    expect(all.body.items.slice(2, 4).map((i) => (i as unknown as { id: string }).id)).toEqual(second.body.items.map((i) => i.id));
    expectStatus(await h.call('GET', `${base()}/audit-logs?cursor=bogus`, { token: owner.token }), 400);
  });
});

describe('alerts', () => {
  it('creates active alerts, filters them and moves them to acknowledged and resolved only', async () => {
    const path = `${base()}/alerts`;
    expectStatus(await h.call('POST', path, { token: checkin.token, body: { severity: 'info', category: 'court', title: 'x' } }), 403);
    expectStatus(await h.call('POST', path, { token: scorekeeper.token, body: { severity: 'warning', category: 'court', title: 'x', status: 'resolved' } }), 400);
    const created = await h.call<{ id: string; status: string }>('POST', path, { token: scorekeeper.token, body: { severity: 'warning', category: 'court', title: 'Court 2 net torn', details: { court: 2 } } });
    expect(expectStatus(created, 201).body.status).toBe('active');
    expectStatus(await h.call('POST', path, { token: owner.token, body: { severity: 'critical', category: 'system', title: 'Power out' } }), 201);
    const warnings = await h.call<{ items: { id: string }[] }>('GET', `${path}?severity=warning`, { token: scorekeeper.token });
    expect(warnings.body.items.map((a) => a.id)).toEqual([created.body.id]);
    const ack = await h.call<{ status: string; acknowledgedBy: string }>('PATCH', `${path}/${created.body.id}`, { token: scorekeeper.token, body: { status: 'acknowledged' } });
    expect(expectStatus(ack, 200).body).toMatchObject({ status: 'acknowledged', acknowledgedBy: scorekeeper.id });
    expect(expectStatus(await h.call<{ status: string }>('PATCH', `${path}/${created.body.id}`, { token: owner.token, body: { status: 'resolved' } }), 200).body.status).toBe('resolved');
    expectStatus(await h.call('PATCH', `${path}/${created.body.id}`, { token: owner.token, body: { status: 'acknowledged' } }), 409);
    expectStatus(await h.call('PATCH', `${path}/${created.body.id}`, { token: owner.token, body: { status: 'active' } }), 400);
    expectStatus(await h.call('PATCH', `${path}/no-alert`, { token: owner.token, body: { status: 'resolved' } }), 404);
    const resolved = await h.call<{ items: { id: string }[] }>('GET', `${path}?status=resolved`, { token: owner.token });
    expect(resolved.body.items.map((a) => a.id)).toEqual([created.body.id]);
  });
});

describe('announcements', () => {
  it('creates, edits, reorders and deletes announcements; check-in staff may read only', async () => {
    const path = `${base()}/announcements`;
    const a = expectStatus(await h.call<{ id: string; order: number }>('POST', path, { token: owner.token, body: { text: 'Welcome!' } }), 201).body;
    const b = expectStatus(await h.call<{ id: string; order: number }>('POST', path, { token: owner.token, body: { text: 'Lunch at noon', isActive: false } }), 201).body;
    expect([a.order, b.order]).toEqual([0, 1]);
    expectStatus(await h.call('POST', path, { token: checkin.token, body: { text: 'nope' } }), 403);
    expectStatus(await h.call('POST', path, { token: owner.token, body: { text: 'x', order: 5 } }), 400);
    expect(expectStatus(await h.call<{ isActive: boolean }>('PATCH', `${path}/${b.id}`, { token: owner.token, body: { isActive: true } }), 200).body.isActive).toBe(true);
    const reordered = await h.call<{ id: string; order: number }[]>('PUT', `${path}/order`, { token: owner.token, body: { announcementIds: [b.id, a.id] } });
    expect(expectStatus(reordered, 200).body.map((x) => [x.id, x.order])).toEqual([[b.id, 0], [a.id, 1]]);
    expectStatus(await h.call('PUT', `${path}/order`, { token: owner.token, body: { announcementIds: [a.id] } }), 422);
    const listed = await h.call<{ items: { id: string }[] }>('GET', path, { token: checkin.token });
    expect(expectStatus(listed, 200).body.items.map((x) => x.id)).toEqual([b.id, a.id]);
    expectStatus(await h.call('DELETE', `${path}/${a.id}`, { token: owner.token }), 204);
    expectStatus(await h.call('DELETE', `${path}/${a.id}`, { token: owner.token }), 404);
    const feed = await h.call<{ items: { type: string; message: string }[] }>('GET', `${base()}/activities`, { token: owner.token });
    expect(feed.body.items.find((i) => i.type === 'announcement')?.message).toBe('Welcome!');
  });
});

describe('reports and public snapshot', () => {
  it('summarizes registrations, matches, courts and champions', async () => {
    const orgId = await h.org(owner);
    const t = (await h.tournament(owner, orgId, { settings: { gamesPerMatch: 3, pointsToWin: 5, mustWinBy: 2, maxPoints: 7 } })).id;
    const courtId = await createCourt(h, owner, t, 1);
    const ws = await workspace(h, owner, t, 2);
    const bracket = await generate(h, owner, ws);
    const [final] = playable(bracket);
    const assigned = await h.call('PUT', `/v1/tournaments/${t}/matches/${final.id}/court-assignment`, { token: owner.token, body: { courtId }, headers: cmd(final.version) });
    expectStatus(assigned, 200);
    h.clock.advance(600);
    expectStatus(await completeWith(h, owner, t, final, 'participant1', 5), 200);
    const report = await h.call<Record<string, unknown> & { categories: { champion: string | null; matchesCompleted: number }[]; courtUtilization: { matches: number }[] }>(
      'GET',
      `/v1/tournaments/${t}/reports/summary`,
      { token: owner.token },
    );
    expect(expectStatus(report, 200).body).toMatchObject({ tournamentId: t, registrations: 2, matchesTotal: 1, matchesCompleted: 1, walkovers: 0, noShows: 0 });
    expect(report.body.categories[0]).toMatchObject({ matchesCompleted: 1, champion: expect.stringMatching(/Test$/) });
    expect(report.body.courtUtilization[0].matches).toBe(1);
    expectStatus(await h.call('GET', `/v1/tournaments/${t}/reports/summary`, { token: checkin.token }), 403);
  });

  it('records the publish, audits it and asks the projector; staff below organizer may not', async () => {
    const path = `${base()}/public-snapshot`;
    expectStatus(await h.call('POST', path, { token: scorekeeper.token, headers: cmd() }), 403);
    const before = h.runtime.snapshots.requests.length;
    const first = await h.call<{ url: string; pushedAt: string; etag: string }>('POST', path, { token: owner.token, headers: cmd() });
    expect(expectStatus(first, 200).body).toMatchObject({ url: expect.stringMatching(/\/t\/.+\/snapshot\.json$/), etag: '"1"' });
    const second = await h.call<{ etag: string }>('POST', path, { token: owner.token, headers: cmd() });
    expect(expectStatus(second, 200).body.etag).toBe('"2"');
    const requests = h.runtime.snapshots.requests.slice(before);
    expect(requests.map((r) => [r.tournamentId, r.version, r.requestedBy])).toEqual([
      [tournamentId, 1, owner.id],
      [tournamentId, 2, owner.id],
    ]);
    const audit = (await h.scanTable()).filter((i) => i.PK === `TOURN#${tournamentId}#LOG` && i.action === 'snapshot_publish');
    expect(audit).toHaveLength(2);
    const meta = await h.call<{ publicSnapshot?: { version?: number } }>('GET', base(), { token: owner.token });
    expect(JSON.stringify(meta.body)).toContain('pushedAt');
  });
});
