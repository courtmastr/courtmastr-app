// @vitest-environment node
// E5 players through the HTTP shim: the tournament roster (contact for organizers only), the global directory on
// GSI3 (SEC-09: no PII in directory, public or player responses), find-or-create with the server-only EMAIL# claim
// (SEC-10: no hijack, one winner of concurrent claims), identity claims, contact reads, stats and history.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness, type TestUser } from './support/harness';
import { cmd, completeWith, createCategory, expectStatus, generate, playable, register, type BracketView } from './support/workspace';

let h: Harness;
let orgAdmin: TestUser;
let organizerB: TestUser;
let checkin: TestUser;
let plain: TestUser;
let tournamentA: string;
let tournamentB: string;

const PII = /@|\+1555|555-0/;

/** A token that carries a verified email claim for an existing persona. */
const withEmail = async (user: TestUser, email: string): Promise<string> => {
  const res = await h.call<{ accessToken: string }>('POST', '/__dev/token', { body: { sub: user.sub, email } });
  return res.body.accessToken;
};

const findOrCreate = (token: string, body: Record<string, unknown>) => h.call<Record<string, unknown>>('POST', '/v1/players', { token, body });

beforeAll(async () => {
  h = await startHarness();
  orgAdmin = await h.user('p-org-admin');
  organizerB = await h.user('p-organizer-b');
  checkin = await h.user('p-checkin');
  plain = await h.user('p-plain');
  const orgA = await h.org(orgAdmin);
  const orgB = await h.org(organizerB);
  tournamentA = (await h.tournament(orgAdmin, orgA)).id;
  tournamentB = (await h.tournament(organizerB, orgB, { settings: { gamesPerMatch: 1, pointsToWin: 5, mustWinBy: 1, maxPoints: 5 } })).id;
  expectStatus(await h.addMember(orgAdmin, tournamentA, checkin, 'checkin'), 201);
});

afterAll(async () => {
  await h.close();
});

describe('tournament roster', () => {
  it('shows contact to organizers only and strips it for check-in staff (SEC-09)', async () => {
    const created = await h.call<{ id: string; globalPlayerId: string | null; email: string }>('POST', `/v1/tournaments/${tournamentA}/players`, {
      token: orgAdmin.token,
      body: { firstName: 'Rosa', lastName: 'Roster', email: 'Rosa@Example.TEST', phone: '+15550100' },
    });
    expectStatus(created, 201);
    expect(created.body.email).toBe('rosa@example.test');
    expect(created.body.globalPlayerId).toBeTypeOf('string');
    const staff = await h.call<{ items: Record<string, unknown>[] }>('GET', `/v1/tournaments/${tournamentA}/players?q=ros`, { token: orgAdmin.token });
    expect(expectStatus(staff, 200).body.items[0]).toMatchObject({ email: 'rosa@example.test', phone: '+15550100' });
    const desk = await h.call<{ items: Record<string, unknown>[] }>('GET', `/v1/tournaments/${tournamentA}/players`, { token: checkin.token });
    expect(JSON.stringify(expectStatus(desk, 200).body)).not.toMatch(PII);
    const updated = await h.call<Record<string, unknown>>('PATCH', `/v1/tournaments/${tournamentA}/players/${created.body.id}`, {
      token: orgAdmin.token,
      body: { lastName: 'Renamed', phone: null },
    });
    expect(expectStatus(updated, 200).body).toMatchObject({ lastName: 'Renamed', email: 'rosa@example.test', phone: null });
  });

  it('an organizer of B cannot read the contact of a player who is only in A (SEC-09)', async () => {
    const created = await h.call<{ id: string; globalPlayerId: string }>('POST', `/v1/tournaments/${tournamentA}/players`, {
      token: orgAdmin.token,
      body: { firstName: 'Only', lastName: 'InA', email: 'only.in.a@example.test', phone: '+15550111' },
    });
    expectStatus(created, 201);
    expectStatus(await h.call('GET', `/v1/tournaments/${tournamentA}/players`, { token: organizerB.token }), 403);
    expectStatus(await h.call('PATCH', `/v1/tournaments/${tournamentA}/players/${created.body.id}`, { token: organizerB.token, body: { firstName: 'X' } }), 403);
    expectStatus(await h.call('GET', `/v1/players/${created.body.globalPlayerId}/contact`, { token: organizerB.token }), 403);
    // Registering the global player into B copies no contact: B's roster entry has only what B's organizer typed.
    const inB = await h.call<Record<string, unknown>>('POST', `/v1/tournaments/${tournamentB}/players`, {
      token: organizerB.token,
      body: { firstName: 'Only', lastName: 'InA', globalPlayerId: created.body.globalPlayerId },
    });
    expect(JSON.stringify(expectStatus(inB, 201).body)).not.toMatch(PII);
    const rosterB = await h.call('GET', `/v1/tournaments/${tournamentB}/players`, { token: organizerB.token });
    expect(JSON.stringify(rosterB.body)).not.toContain('only.in.a');
    const global = await h.call('GET', `/v1/players/${created.body.globalPlayerId}`, { token: organizerB.token });
    expect(JSON.stringify(expectStatus(global, 200).body)).not.toMatch(PII);
  });

  it('refuses to delete a player with registrations and rejects unknown global players', async () => {
    const categoryId = await createCategory(h, orgAdmin, tournamentA);
    const player = await h.call<{ id: string }>('POST', `/v1/tournaments/${tournamentA}/players`, { token: orgAdmin.token, body: { firstName: 'Del', lastName: 'Me' } });
    await register(h, orgAdmin, tournamentA, categoryId, player.body.id);
    expectStatus(await h.call('DELETE', `/v1/tournaments/${tournamentA}/players/${player.body.id}`, { token: orgAdmin.token }), 409);
    const free = await h.call<{ id: string }>('POST', `/v1/tournaments/${tournamentA}/players`, { token: orgAdmin.token, body: { firstName: 'Free', lastName: 'Me' } });
    expectStatus(await h.call('DELETE', `/v1/tournaments/${tournamentA}/players/${free.body.id}`, { token: orgAdmin.token }), 204);
    expectStatus(await h.call('POST', `/v1/tournaments/${tournamentA}/players`, { token: orgAdmin.token, body: { firstName: 'X', lastName: 'Y', globalPlayerId: 'nobody' } }), 422);
  });
});

describe('global directory and find-or-create', () => {
  it('finds the existing player (200) or creates one (201) and never returns contact data', async () => {
    const first = await findOrCreate(orgAdmin.token, { firstName: 'Dana', lastName: 'Directory', email: 'dana@example.test', phone: '+15550123' });
    expectStatus(first, 201);
    const again = await findOrCreate(orgAdmin.token, { firstName: 'Other', lastName: 'Name', email: 'DANA@example.test' });
    expect(expectStatus(again, 200).body.id).toBe(first.body.id);
    expect(JSON.stringify([first.body, again.body])).not.toMatch(PII);
    expectStatus(await findOrCreate(orgAdmin.token, { firstName: 'No', lastName: 'Email' }), 422);
  });

  it('searches the directory without exposing PII (staff and public)', async () => {
    await findOrCreate(orgAdmin.token, { firstName: 'Zed', lastName: 'Zebrafish', email: 'zed@example.test', phone: '+15550199' });
    const staff = await h.call<{ items: { id: string; firstName: string }[] }>('GET', '/v1/players?q=zebra', { token: orgAdmin.token });
    expect(expectStatus(staff, 200).body.items.map((p) => p.firstName)).toEqual(['Zed']);
    expect(JSON.stringify(staff.body)).not.toMatch(PII);
    const byEmail = await h.call<{ items: unknown[] }>('GET', '/v1/players?email=zed@example.test', { token: orgAdmin.token });
    expect(byEmail.body.items).toHaveLength(1);
    expect(JSON.stringify(byEmail.body)).not.toMatch(PII);
    const pub = await h.call<{ items: { id: string; displayName: string }[] }>('GET', '/v1/public/players?q=zebrafish%20z');
    expect(expectStatus(pub, 200).body.items.map((p) => p.displayName)).toEqual(['Zed Zebrafish']);
    expect(JSON.stringify(pub.body)).not.toMatch(PII);
    const profile = await h.call('GET', `/v1/public/players/${pub.body.items[0].id}`);
    expect(JSON.stringify(expectStatus(profile, 200).body)).not.toMatch(PII);
    expectStatus(await h.call('GET', '/v1/players?q=zebra', { token: plain.token }), 403);
    expectStatus(await h.call('GET', '/v1/players', { token: orgAdmin.token }), 400);
  });

  it('lets a plain user create only their own identity, linked to them', async () => {
    const token = await withEmail(plain, 'plain.user@example.test');
    expectStatus(await findOrCreate(token, { firstName: 'Not', lastName: 'Mine', email: 'someone.else@example.test' }), 403);
    const mine = await findOrCreate(token, { firstName: 'Plain', lastName: 'User', email: 'Plain.User@example.test' });
    expect(expectStatus(mine, 201).body).toMatchObject({ userId: plain.id, isVerified: true });
    const contact = await h.call<Record<string, unknown>>('GET', `/v1/players/${String(mine.body.id)}/contact`, { token });
    expect(expectStatus(contact, 200).body.email).toBe('plain.user@example.test');
    const renamed = await h.call<Record<string, unknown>>('PATCH', `/v1/players/${String(mine.body.id)}`, { token, body: { firstName: 'Plainer' } });
    expect(expectStatus(renamed, 200).body.firstName).toBe('Plainer');
  });

  it('of two concurrent creates for one email exactly one claim wins (SEC-10)', async () => {
    const email = `race-${Date.now()}@example.test`;
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => findOrCreate(orgAdmin.token, { firstName: `Racer${i}`, lastName: 'Race', email })));
    expect(results.every((r) => r.status === 200 || r.status === 201)).toBe(true);
    expect(new Set(results.map((r) => r.body.id)).size).toBe(1);
    const claims = (await h.scanTable()).filter((i) => i.PK === `EMAIL#${email}`);
    expect(claims).toHaveLength(1);
    const profiles = (await h.scanTable()).filter((i) => i.type === 'GlobalPlayer' && i.lastName === 'Race');
    expect(profiles).toHaveLength(1);
  });

  it('cannot hijack an email held by another player (SEC-10)', async () => {
    const victim = await findOrCreate(orgAdmin.token, { firstName: 'Vic', lastName: 'Tim', email: 'victim@example.test' });
    const token = await withEmail(organizerB, 'attacker@example.test');
    const own = await findOrCreate(orgAdmin.token, { firstName: 'Att', lastName: 'Acker', email: 'attacker@example.test' });
    const claim = await h.call('POST', `/v1/players/${String(own.body.id)}/claim`, { token, headers: cmd() });
    expectStatus(claim, 200);
    expectStatus(await h.call('PATCH', `/v1/players/${String(own.body.id)}`, { token, body: { email: 'victim@example.test' } }), 403);
    const admin = await h.user('p-hijack-admin', { groups: ['admin'] });
    expectStatus(await h.call('PATCH', `/v1/players/${String(own.body.id)}`, { token: admin.token, body: { email: 'victim@example.test' } }), 409);
    const holder = (await h.scanTable()).find((i) => i.PK === 'EMAIL#victim@example.test');
    expect(holder?.playerId).toBe(victim.body.id);
    expectStatus(await h.call('POST', `/v1/players/${String(victim.body.id)}/claim`, { token, headers: cmd() }), 422);
  });

  it('moves the email claim only to the caller\'s own verified email; a platform admin may set any (A-02)', async () => {
    const owner = await h.user('p-mover');
    const token = await withEmail(owner, 'mover@example.test');
    const own = await findOrCreate(token, { firstName: 'Mo', lastName: 'Ver', email: 'mover@example.test' });
    expect(expectStatus(own, 201).body.userId).toBe(owner.id);
    const path = `/v1/players/${String(own.body.id)}`;
    const claimOf = async (email: string) => (await h.scanTable()).find((i) => i.PK === `EMAIL#${email}`)?.playerId;

    const squat = await h.call<{ code: string }>('PATCH', path, { token, body: { email: 'unclaimed.victim@example.test' } });
    expect(expectStatus(squat, 403).body.code).toBe('EMAIL_MISMATCH');
    expect(await claimOf('unclaimed.victim@example.test')).toBeUndefined();
    expect(await claimOf('mover@example.test')).toBe(own.body.id);
    expectStatus(await h.call('PATCH', path, { token: owner.token, body: { email: 'mover2@example.test' } }), 403);

    expectStatus(await h.call('PATCH', path, { token, body: { email: 'Mover@Example.test', firstName: 'Moe' } }), 200);
    const newToken = await withEmail(owner, 'mover2@example.test');
    expectStatus(await h.call('PATCH', path, { token: newToken, body: { email: 'MOVER2@example.test' } }), 200);
    expect(await claimOf('mover2@example.test')).toBe(own.body.id);
    expect(await claimOf('mover@example.test')).toBeUndefined();

    const admin = await h.user('p-email-admin', { groups: ['admin'] });
    expectStatus(await h.call('PATCH', path, { token: admin.token, body: { email: 'support.fixed@example.test' } }), 200);
    expect(await claimOf('support.fixed@example.test')).toBe(own.body.id);
  });

  it('claims schema-valid emails with # or % without a 500, and refuses over-long ones with 422 (CP-122)', async () => {
    const hash = await findOrCreate(orgAdmin.token, { firstName: 'Ha', lastName: 'Sh', email: 'a#b@example.test' });
    expectStatus(hash, 201);
    const pct = await findOrCreate(orgAdmin.token, { firstName: 'Pe', lastName: 'Rcent', email: 'a%23b@example.test' });
    expectStatus(pct, 201);
    expect(pct.body.id).not.toBe(hash.body.id);
    expect(expectStatus(await findOrCreate(orgAdmin.token, { firstName: 'X', lastName: 'Y', email: 'A#B@example.test' }), 200).body.id).toBe(hash.body.id);
    const roster = await h.call('POST', `/v1/tournaments/${tournamentA}/players`, { token: orgAdmin.token, body: { firstName: 'R', lastName: 'H', email: 'r#h@example.test' } });
    expectStatus(roster, 201);
    expectStatus(await findOrCreate(orgAdmin.token, { firstName: 'Lo', lastName: 'Ng', email: `${'a'.repeat(70)}@example.test` }), 422);
  });
});

describe('identity claims, stats and history', () => {
  it('claims with a matching verified email once, and aggregates stats when the tournament completes', async () => {
    const holder = await h.user('p-holder');
    const token = await withEmail(holder, 'holder@example.test');
    const categoryId = await createCategory(h, organizerB, tournamentB);
    const regs: string[] = [];
    const globalIds: string[] = [];
    for (const [first, email] of [
      ['Holder', 'holder@example.test'],
      ['Rival', 'rival@example.test'],
    ]) {
      const player = await h.call<{ id: string; globalPlayerId: string }>('POST', `/v1/tournaments/${tournamentB}/players`, {
        token: organizerB.token,
        body: { firstName: first, lastName: 'Stats', email },
      });
      globalIds.push(player.body.globalPlayerId);
      regs.push(await register(h, organizerB, tournamentB, categoryId, player.body.id));
    }
    expectStatus(await h.call('POST', `/v1/players/${globalIds[1]}/claim`, { token, headers: cmd() }), 422);
    const claimed = await h.call<Record<string, unknown>>('POST', `/v1/players/${globalIds[0]}/claim`, { token, headers: cmd() });
    expect(expectStatus(claimed, 200).body).toMatchObject({ playerId: globalIds[0], userId: holder.id, isVerified: true });
    const otherToken = await withEmail(plain, 'holder@example.test');
    expectStatus(await h.call('POST', `/v1/players/${globalIds[0]}/claim`, { token: otherToken, headers: cmd() }), 409);

    const bracket: BracketView = await generate(h, organizerB, { tournamentId: tournamentB, categoryId, registrationIds: regs });
    for (const m of playable(bracket)) {
      const winner = m.participant1Id === regs[0] ? 'participant1' : 'participant2';
      const current = await h.call<{ version: number }>('GET', `/v1/tournaments/${tournamentB}/matches/${m.id}`, { token: organizerB.token });
      const done = await h.call('POST', `/v1/tournaments/${tournamentB}/matches/${m.id}/complete`, {
        token: organizerB.token,
        body: { scores: [winner === 'participant1' ? { gameNumber: 1, score1: 5, score2: 2 } : { gameNumber: 1, score1: 2, score2: 5 }] },
        headers: cmd(current.body.version),
      });
      if (done.status !== 200) expectStatus(await completeWith(h, organizerB, tournamentB, m, winner, 5), 200);
    }
    for (const to of ['REG_OPEN', 'REG_CLOSED', 'SEEDING', 'BRACKET_GENERATED', 'BRACKET_LOCKED', 'LIVE', 'COMPLETED']) {
      expectStatus(await h.call('POST', `/v1/tournaments/${tournamentB}/state-transitions`, { token: organizerB.token, body: { to }, headers: cmd() }), 200);
    }
    const stats = await h.call<{ stats: { overall: Record<string, number> } }>('GET', `/v1/players/${globalIds[0]}/stats`, { token });
    expect(expectStatus(stats, 200).body.stats.overall).toMatchObject({ wins: 1, losses: 0, tournamentsPlayed: 1 });
    const rival = await h.call<{ stats: { overall: Record<string, number> } }>('GET', `/v1/players/${globalIds[1]}/stats`, { token: organizerB.token });
    expect(rival.body.stats.overall).toMatchObject({ wins: 0, losses: 1 });
    const history = await h.call<{ items: { tournamentId: string; matches: { result: string; opponentName: string }[] }[] }>('GET', `/v1/players/${globalIds[0]}/history`, { token });
    expect(expectStatus(history, 200).body.items[0]).toMatchObject({ tournamentId: tournamentB });
    expect(history.body.items[0].matches[0]).toMatchObject({ result: 'win', opponentName: 'Rival Stats' });
    // A second aggregation run (e.g. a retried completion) does not double count (COR-12).
    const { aggregateTournamentStats } = await import('../src/workspace/stats');
    const meta = await h.runtime.deps.repos.tournaments.get(tournamentB);
    const ran = await aggregateTournamentStats({ deps: h.runtime.deps, now: h.clock.now() } as never, meta!);
    expect(ran).toBe(false);
    const again = await h.call<{ stats: { overall: Record<string, number> } }>('GET', `/v1/players/${globalIds[0]}/stats`, { token });
    expect(again.body.stats.overall.wins).toBe(1);
    expectStatus(await h.call('GET', `/v1/players/${globalIds[0]}/stats`, { token: plain.token }), 403);
  });
});

describe('rate limits', () => {
  it('limits find-or-create per caller (a 200 versus 201 reveals whether an email is known)', async () => {
    const limited = await startHarness({ rateLimitOverrides: { findOrCreatePlayer: { key: 'sub', limit: 3, windowSeconds: 3600 } } });
    try {
      const admin = await limited.user('rl-admin');
      await limited.org(admin);
      const statuses: number[] = [];
      for (let i = 0; i < 5; i += 1) {
        statuses.push((await limited.call('POST', '/v1/players', { token: admin.token, body: { firstName: 'R', lastName: `L${i}`, email: `rl${i}@example.test` } })).status);
      }
      expect(statuses).toEqual([201, 201, 201, 429, 429]);
    } finally {
      await limited.close();
    }
  });
});
