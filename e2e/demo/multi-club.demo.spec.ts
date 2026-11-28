// Multi-club demo checks (docs/testing/DEMO_TESTER_GUIDE.md). Each test is one case from the guide (TC-xx).
// Runs against the seeded demo clubs on staging (DEMO_BASE_URL) or on the local stack. See e2e/demo/support.ts.
import { test, expect } from '@playwright/test';
import {
  ACCOUNTS,
  DENIED,
  call,
  clubAccount,
  discoverClubs,
  ensureSeeded,
  inProgressMatches,
  liveOf,
  ok,
  sameScores,
  signIn,
  tokenFor,
  type DemoClub,
} from './support';

test.describe.configure({ mode: 'serial' });

const CLUBS = ['lakeside', 'riverside', 'summit'] as const;
let clubs: Record<string, DemoClub>;

test.beforeAll(async () => {
  test.setTimeout(300_000);
  ensureSeeded();
  clubs = await discoverClubs();
});

const others = (club: string): string[] => CLUBS.filter((c) => c !== club);

test.describe('seeded data', () => {
  test('TC-01 every club has completed, live and upcoming tournaments', async () => {
    for (const key of CLUBS) {
      const states = clubs[key].tournaments.map((t) => t.state);
      expect(states, key).toContain('COMPLETED');
      expect(states, key).toContain('LIVE');
      expect(states.some((s) => s === 'REG_OPEN' || s === 'DRAFT'), key).toBe(true);
    }
  });

  test('TC-02 every live tournament has a match on court right now', async () => {
    const admin = await tokenFor('admin');
    for (const key of CLUBS) expect((await inProgressMatches(liveOf(clubs[key]).id, admin)).length, key).toBeGreaterThan(0);
  });
});

test.describe('cross-org isolation', () => {
  for (const club of CLUBS) {
    test(`TC-10 ${club} owner and organizer see only their own club`, async () => {
      for (const role of ['org-admin', 'org-organizer'] as const) {
        const a = clubAccount(club, role);
        const token = await tokenFor(a.key);
        const me = ok<{ orgs: { orgId?: string; id?: string }[] }>(`me ${a.key}`, await call('GET', '/v1/me', token));
        const orgIds = me.orgs.map((o) => o.orgId ?? o.id);
        expect(orgIds, a.key).toContain(clubs[club].orgId);
        for (const other of others(club)) {
          expect(orgIds, `${a.key} must not be in ${other}`).not.toContain(clubs[other].orgId);
          // TC-11: reads of another club are refused.
          expect(DENIED, `${a.key} GET org ${other}`).toContain((await call('GET', `/v1/orgs/${clubs[other].orgId}`, token)).status);
          const listed = await call('GET', `/v1/tournaments?limit=100&orgId=${clubs[other].orgId}`, token);
          if (listed.status === 200) expect((listed.body as { items: unknown[] }).items, `${a.key} lists ${other}`).toEqual([]);
          else expect(DENIED).toContain(listed.status);
          for (const t of clubs[other].tournaments) {
            expect(DENIED, `${a.key} GET ${t.name}`).toContain((await call('GET', `/v1/tournaments/${t.id}`, token)).status);
          }
        }
      }
    });
  }

  test('TC-12 an organizer cannot change another club\'s tournament', async () => {
    const token = await tokenFor(clubAccount('riverside', 'org-admin').key);
    const target = liveOf(clubs.summit);
    expect(DENIED).toContain((await call('POST', `/v1/tournaments/${target.id}/courts`, token, { name: 'Intruder Court', number: 99 })).status);
    expect(DENIED).toContain((await call('POST', `/v1/tournaments/${target.id}/state-transitions`, token, { to: 'COMPLETED', unlock: false })).status);
    expect(DENIED).toContain((await call('POST', `/v1/orgs/${clubs.summit.orgId}/members`, token, { email: 'riverside.owner@example.com', role: 'admin' })).status);
  });

  test('TC-13 a scorekeeper cannot score another club\'s live match', async () => {
    const admin = await tokenFor('admin');
    const lakesideScorer = await tokenFor(clubAccount('lakeside', 'scorekeeper').key);
    const target = liveOf(clubs.summit);
    const [match] = await inProgressMatches(target.id, admin);
    const res = await call('PUT', `/v1/tournaments/${target.id}/matches/${match.id}/scores`, lakesideScorer,
      { scores: [{ gameNumber: 1, score1: 21, score2: 0 }], complete: true }, { 'if-match': `"${match.version}"` });
    expect(DENIED).toContain(res.status);
    const after = ok<{ status: string; version: number }>('re-read', await call('GET', `/v1/tournaments/${target.id}/matches/${match.id}`, admin));
    expect(after.status).toBe('in_progress');
  });

  test('TC-14 a user with no membership sees no club data', async () => {
    const token = await tokenFor('outsider');
    const me = ok<{ orgs: unknown[] }>('me outsider', await call('GET', '/v1/me', token));
    expect(me.orgs).toEqual([]);
    for (const key of CLUBS) {
      expect(DENIED).toContain((await call('GET', `/v1/orgs/${clubs[key].orgId}`, token)).status);
      expect(DENIED).toContain((await call('GET', `/v1/tournaments/${liveOf(clubs[key]).id}/registrations?limit=10`, token)).status);
    }
  });
});

test.describe('role permissions inside a club', () => {
  test('TC-20 scorekeeper can read the live tournament but not change settings or courts', async () => {
    const t = liveOf(clubs.riverside);
    const token = await tokenFor(clubAccount('riverside', 'scorekeeper').key);
    ok('scorer reads matches', await call('GET', `/v1/tournaments/${t.id}/matches?limit=5`, token));
    expect(DENIED).toContain((await call('PATCH', `/v1/tournaments/${t.id}`, token, { name: 'Renamed by scorer' })).status);
    expect(DENIED).toContain((await call('POST', `/v1/tournaments/${t.id}/courts`, token, { name: 'Scorer Court', number: 98 })).status);
    expect(DENIED).toContain((await call('POST', `/v1/tournaments/${t.id}/members`, token, { email: 'tester.outsider@example.com', role: 'organizer' })).status);
  });

  test('TC-21 check-in volunteer can see registrations but cannot score', async () => {
    const t = liveOf(clubs.summit);
    const admin = await tokenFor('admin');
    const token = await tokenFor(clubAccount('summit', 'checkin').key);
    ok('checkin reads registrations', await call('GET', `/v1/tournaments/${t.id}/registrations?limit=5`, token));
    const [match] = await inProgressMatches(t.id, admin);
    const res = await call('PUT', `/v1/tournaments/${t.id}/matches/${match.id}/scores`, token,
      { scores: [{ gameNumber: 1, score1: 21, score2: 0 }], complete: true }, { 'if-match': `"${match.version}"` });
    expect(DENIED).toContain(res.status);
  });

  test('TC-22 a volunteer of one tournament has no access to the club\'s other tournaments', async () => {
    const token = await tokenFor(clubAccount('summit', 'scorekeeper').key);
    const completed = clubs.summit.tournaments.find((t) => t.state === 'COMPLETED');
    expect(completed).toBeDefined();
    expect(DENIED).toContain((await call('GET', `/v1/tournaments/${completed!.id}/registrations?limit=5`, token)).status);
  });

  test('TC-23 only the platform admin can create a club', async () => {
    const token = await tokenFor(clubAccount('summit', 'org-admin').key);
    expect(DENIED).toContain((await call('POST', '/v1/orgs', token, { name: 'Rogue Club', slug: `rogue-${Date.now().toString(36)}` })).status);
  });
});

test.describe('concurrent live scoring', () => {
  test('TC-30 three clubs score their live matches at the same moment', async () => {
    const admin = await tokenFor('admin');
    const writes = await Promise.all(CLUBS.map(async (club) => {
      const t = liveOf(clubs[club]);
      const scorer = await tokenFor(clubAccount(club, 'scorekeeper').key);
      const [match] = await inProgressMatches(t.id, admin);
      // Re-sends the current in-progress score: a real write with a version bump, but the demo data stays the same.
      return call('PUT', `/v1/tournaments/${t.id}/matches/${match.id}/scores`, scorer,
        sameScores(match), { 'if-match': `"${match.version}"` });
    }));
    for (const [i, w] of writes.entries()) expect([200, 201], `${CLUBS[i]}: ${JSON.stringify(w.body).slice(0, 200)}`).toContain(w.status);
  });

  test('TC-31 two scorers on the same match: the stale write is rejected, not lost', async () => {
    const admin = await tokenFor('admin');
    const t = liveOf(clubs.summit);
    const [match] = await inProgressMatches(t.id, admin);
    const tokens = await Promise.all(['summit-scorer', 'summit-scorer2'].map((k) => tokenFor(k)));
    const results = await Promise.all(tokens.map((token) => call('PUT', `/v1/tournaments/${t.id}/matches/${match.id}/scores`, token,
      sameScores(match), { 'if-match': `"${match.version}"` })));
    const statuses = results.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 200 || s === 201), statuses.join(',')).toHaveLength(1);
    expect([409, 412, 428], statuses.join(',')).toContain(statuses.find((s) => s !== 200 && s !== 201));
  });
});

test.describe('public pages', () => {
  test('TC-40 each live tournament is public and carries no personal data', async () => {
    for (const key of CLUBS) {
      const t = liveOf(clubs[key]);
      const res = await call('GET', `/v1/public/tournaments/${t.slug}`);
      expect(res.status, t.slug).toBe(200);
      expect(JSON.stringify(res.body)).not.toMatch(/"(email|phone|phoneNumber)"\s*:\s*"[^"]+"/);
      expect((res.body as { name: string }).name).toBe(t.name);
    }
  });

  test('TC-41 a draft tournament is not public', async () => {
    const draft = clubs.summit.tournaments.find((t) => t.state === 'DRAFT');
    expect(draft).toBeDefined();
    expect([403, 404]).toContain((await call('GET', `/v1/public/tournaments/${draft!.slug}`)).status);
  });

  test('TC-42 a club\'s public page lists only that club\'s tournaments', async () => {
    for (const key of CLUBS) {
      const res = await call('GET', `/v1/public/orgs/${clubs[key].slug}/tournaments`);
      expect(res.status, clubs[key].slug).toBe(200);
      const names = JSON.stringify(res.body);
      for (const other of others(key)) for (const t of clubs[other].tournaments) expect(names, `${key} page shows ${t.name}`).not.toContain(t.name);
    }
  });

  test('TC-43 the public page renders the live tournament in a browser', async ({ page }) => {
    const t = liveOf(clubs.summit);
    // The page needs a published snapshot; a deployment without the publishing path has none (seed warns).
    const snapshot = await call('GET', `/v1/public/tournaments/${t.slug}/snapshot`);
    test.skip(snapshot.status !== 200, `no public snapshot in this environment (HTTP ${snapshot.status})`);
    await page.goto(`/t/${t.slug}`);
    await expect(page.getByText(t.name).first()).toBeVisible({ timeout: 30_000 });
  });
});

test.describe('signed-in UI', () => {
  for (const club of CLUBS) {
    test(`TC-50 ${club} organizer's tournament list shows only their club`, async ({ page }) => {
      await signIn(page, clubAccount(club, 'org-organizer').key);
      await page.goto('/tournaments');
      await expect(page.getByText(liveOf(clubs[club]).name).first()).toBeVisible({ timeout: 30_000 });
      for (const other of others(club)) for (const t of clubs[other].tournaments) await expect(page.getByText(t.name)).toHaveCount(0);
    });
  }
});

test('TC-99 every demo account can sign in', async () => {
  for (const a of ACCOUNTS) expect(await tokenFor(a.key), a.key).toBeTruthy();
});
