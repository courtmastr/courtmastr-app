// @vitest-environment node
// Spec 05, PR 5a-1: league sessions on the in-process fake, following Rehearsal B steps 2, 4 and 5 (fixtures are
// created without the ledger until 5a-2). Ana, Ben, Cal and Dee play AB-CD, AC-BD and AD-BC.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RequestContext } from '../src/context';
import { keys } from '../src/data/keys';
import { createSessionFixtures } from '../src/league/fixtures';
import { closeSession, loadSession } from '../src/league/session';
import { loadRoster } from '../src/league/standings';
import { startHarness, type Harness, type TestUser } from './support/harness';
import { cmd, createPlayer, expectStatus, getMatch } from './support/workspace';

interface Session {
  id: string;
  categoryId: string;
  state: string;
  counter: number;
  lineup: string[];
  snapshotCount: number;
  version: number;
}
interface Row {
  personId: string;
  name: string;
  won: number;
  pointsDifference: number;
}
interface Problem {
  code?: string;
  personIds?: string[];
}

// Fixed days far from the real date: the player view treats a session on the real "today" differently.
const DAY = '2031-03-01';
let h: Harness;
let owner: TestUser;
let leagueId: string;
const people: Record<'ana' | 'ben' | 'cal' | 'dee' | 'eve', { playerId: string; personId: string }> = {} as never;

const base = (): string => `/v1/tournaments/${leagueId}`;
const ctxFor = (): RequestContext =>
  ({
    deps: h.runtime.deps,
    now: h.clock.now(),
    principal: { kind: 'user', sub: owner.sub, userId: owner.id },
    authz: { grantedBy: 'tournament:organizer' },
    ifMatch: null,
    idempotency: null,
    logger: h.logger,
  }) as unknown as RequestContext;

const attend = async (who: keyof typeof people, disposition = 'present'): Promise<{ disposition: string; personId: string }> =>
  expectStatus(await h.call<{ disposition: string; personId: string }>('PUT', `${base()}/players/${people[who].playerId}/attendance`, { token: owner.token, body: { disposition, dateKey: DAY }, headers: cmd() }), 200).body;

const newSession = async (name: string): Promise<Session> =>
  expectStatus(await h.call<Session>('POST', `${base()}/league-sessions`, { token: owner.token, body: { name, day: DAY, startAt: `${DAY}T18:00:00Z`, endAt: `${DAY}T21:00:00Z` }, headers: cmd() }), 201).body;

const lock = (s: Session, personIds: string[]) => h.call<Session & Problem>('POST', `${base()}/league-sessions/${s.id}/lineup`, { token: owner.token, body: { personIds }, headers: cmd(s.version) });
const close = (sessionId: string, expectedCounter: number, key?: string) => h.call<Session & Problem & { counter: number }>('POST', `${base()}/league-sessions/${sessionId}/close`, { token: owner.token, body: { expectedCounter }, headers: cmd(undefined, key) });
const reopen = (sessionId: string, reason: string) => h.call<Session & Problem>('POST', `${base()}/league-sessions/${sessionId}/reopen`, { token: owner.token, body: { reason }, headers: cmd() });
const standings = async (sessionId?: string): Promise<{ rows: Row[]; source: string }> =>
  expectStatus(await h.call<{ rows: Row[]; source: string }>('GET', `${base()}/league-standings${sessionId ? `?sessionId=${sessionId}` : ''}`, { token: owner.token }), 200).body;
const table = (rows: Row[]): string[] => rows.map((r) => `${r.name.split(' ')[0]} ${r.won} ${r.pointsDifference >= 0 ? '+' : ''}${r.pointsDifference}`);

const complete = async (matchId: string, games: [number, number][]) => {
  const m = await getMatch(h, owner, leagueId, matchId);
  return h.call<Problem>('POST', `${base()}/matches/${matchId}/complete`, { token: owner.token, body: { scores: games.map(([score1, score2], i) => ({ gameNumber: i + 1, score1, score2 })) }, headers: cmd(m.version) });
};
const correct = async (matchId: string, games: [number, number][], reason = 'umpire sheet') => {
  const m = await getMatch(h, owner, leagueId, matchId);
  return h.call<Problem>('POST', `${base()}/matches/${matchId}/corrections`, { token: owner.token, body: { scores: games.map(([score1, score2], i) => ({ gameNumber: i + 1, score1, score2 })), reason }, headers: cmd(m.resultRevision ?? undefined) });
};

beforeAll(async () => {
  h = await startHarness();
  owner = await h.user('league-owner');
  const orgId = await h.org(owner);
  leagueId = (await h.tournament(owner, orgId, { kind: 'league', startDate: `${DAY}T08:00:00Z`, endDate: '2031-03-02T18:00:00Z', settings: { minRestTimeMinutes: 0, gamesPerMatch: 3, pointsToWin: 21, mustWinBy: 2, maxPoints: 30 } })).id;
  for (const who of ['ana', 'ben', 'cal', 'dee', 'eve'] as const) {
    const playerId = await createPlayer(h, owner, leagueId, who[0].toUpperCase() + who.slice(1));
    people[who] = { playerId, personId: '' };
  }
});

afterAll(async () => {
  await h.close();
});

describe('league sessions (spec 05, 5a-1)', () => {
  let session: Session;
  const matchIds = new Map<string, string>();

  it('a league is created with bibs off; a session needs a league', async () => {
    const league = expectStatus(await h.call<{ kind: string; settings: { bibsEnabled?: boolean } }>('GET', base(), { token: owner.token }), 200).body;
    expect(league).toMatchObject({ kind: 'league', settings: { bibsEnabled: false } });
    const orgId = await h.org(owner);
    const plain = await h.tournament(owner, orgId);
    const refused = await h.call<Problem>('POST', `/v1/tournaments/${plain.id}/league-sessions`, { token: owner.token, body: { name: 'x', day: DAY, startAt: `${DAY}T18:00:00Z`, endAt: `${DAY}T21:00:00Z` }, headers: cmd() });
    expect(expectStatus(refused, 409).body.code).toBe('NOT_A_LEAGUE');
  });

  it('step 2: lock refuses an absent person, stores four in order, pins the rules; a later arrival is late', async () => {
    session = await newSession('Week 1');
    expect(session).toMatchObject({ state: 'open', counter: 0, lineup: [], snapshotCount: 0 });
    for (const who of ['ana', 'ben', 'cal'] as const) people[who].personId = (await attend(who)).personId;
    // Dee has not arrived yet: her person id comes from the roster.
    const roster = await loadRoster(ctxFor(), leagueId);
    people.dee.personId = roster.personOfPlayer.get(people.dee.playerId) as string;
    people.eve.personId = roster.personOfPlayer.get(people.eve.playerId) as string;
    const lineup = [people.ana.personId, people.ben.personId, people.cal.personId, people.dee.personId];

    const absent = expectStatus(await lock(session, lineup), 409).body;
    expect(absent).toMatchObject({ code: 'NOT_PRESENT', personIds: [people.dee.personId] });
    const twice = expectStatus(await lock(session, [people.ana.personId, people.ana.personId]), 409).body;
    expect(twice).toMatchObject({ code: 'DUPLICATE_PERSON', personIds: [people.ana.personId] });

    expect((await attend('dee')).disposition).toBe('present');
    session = expectStatus(await lock(session, lineup), 200).body;
    expect(session).toMatchObject({ state: 'locked', lineup });
    expect(expectStatus(await lock(session, lineup), 409).body.code).toBe('LINEUP_LOCKED');

    // The league's rules change to 15 after the lock; the session keeps 21.
    const league = expectStatus(await h.call<{ version: number; settings: Record<string, unknown> }>('GET', base(), { token: owner.token }), 200).body;
    expectStatus(await h.call('PATCH', `${base()}/settings`, { token: owner.token, body: { pointsToWin: 15 }, headers: cmd(league.version) }), 200);
    const stored = await loadSession(ctxFor(), leagueId, session.id);
    expect(stored.rules).toMatchObject({ pointsToWin: 21 });
    const category = await h.runtime.deps.table.get(keys.category(leagueId, session.categoryId), { consistent: true });
    expect(category).toMatchObject({ format: 'league_session', scoringOverrideEnabled: true, scoringConfig: { pointsToWin: 21 } });

    // Eve arrives after the lock and is not in the lineup: the desk stores present, the session shows her as late
    // standby (decision 12, derived on read).
    h.clock.advance(60);
    expect((await attend('eve')).disposition).toBe('present');
    const detail = expectStatus(await h.call<{ standby: { personId: string; late?: boolean }[]; lineup: { name: string }[] }>('GET', `${base()}/league-sessions/${session.id}`, { token: owner.token }), 200).body;
    expect(detail.standby).toMatchObject([{ personId: people.eve.personId, late: true }]);
    expect(detail.lineup.map((p) => p.name.split(' ')[0])).toEqual(['Ana', 'Ben', 'Cal', 'Dee']);
  });

  it('step 4: three fixtures, results feed the table Ana 2 +7, Ben 2 +5, Cal 2 -1, Dee 0 -11', async () => {
    const created = await createSessionFixtures(ctxFor(), await loadSession(ctxFor(), leagueId, session.id), await loadRoster(ctxFor(), leagueId));
    expect([...created.matchIds.keys()]).toEqual([`${session.id}-G1-R1`, `${session.id}-G1-R2`, `${session.id}-G1-R3`]);
    for (const [k, v] of created.matchIds) matchIds.set(k.split('-').slice(-1)[0], v);
    // Idempotent: a second run keeps the same matches.
    const again = await createSessionFixtures(ctxFor(), await loadSession(ctxFor(), leagueId, session.id), await loadRoster(ctxFor(), leagueId));
    expect([...again.matchIds.values()]).toEqual([...created.matchIds.values()]);
    const m1 = await getMatch(h, owner, leagueId, matchIds.get('R1') as string);
    expect(m1).toMatchObject({ fixtureKey: `${session.id}-G1-R1`, group: 1 });

    expect(expectStatus(await complete(matchIds.get('R1') as string, [[21, 20], [21, 18]]), 422).body).toBeTruthy(); // 21-20 is not a game
    expectStatus(await complete(matchIds.get('R1') as string, [[21, 18], [21, 18]]), 200); // AB beat CD by 6
    expectStatus(await complete(matchIds.get('R2') as string, [[21, 19], [19, 21], [21, 18]]), 200); // AC beat BD by 3
    expectStatus(await complete(matchIds.get('R3') as string, [[21, 19], [19, 21], [19, 21]]), 200); // BC beat AD by 2
    const live = await standings(session.id);
    expect(live.source).toBe('live');
    expect(table(live.rows)).toEqual(['Ana 2 +7', 'Ben 2 +5', 'Cal 2 -1', 'Dee 0 -11']);
    const detail = expectStatus(await h.call<{ pendingResults: number; fixtures: { sideA: { personId: string }[] }[] }>('GET', `${base()}/league-sessions/${session.id}`, { token: owner.token }), 200).body;
    expect(detail.pendingResults).toBe(0);
    expect(detail.fixtures[1].sideA.map((p) => p.personId)).toEqual([people.ana.personId, people.cal.personId]);
  });

  it('step 5: correction then close gives snapshot 1; closed refuses a correction; reopen, correct and close again', async () => {
    expectStatus(await correct(matchIds.get('R3') as string, [[19, 21], [21, 19], [21, 19]]), 200); // AD now beat BC by 2
    const read = expectStatus(await h.call<Session>('GET', `${base()}/league-sessions/${session.id}`, { token: owner.token }), 200).body as unknown as { session: Session };
    expect(read.session.counter).toBe(4);
    expect(expectStatus(await close(session.id, 3), 409).body.code).toBe('STALE_COUNTER');
    const key = '6f1c9e2a-1b3d-4c5e-8f70-9a1b2c3d4e5f';
    const closed = expectStatus(await close(session.id, 4, key), 200).body;
    expect(closed).toMatchObject({ state: 'closed', snapshotCount: 1 });
    // The same key returns the stored answer.
    expect(expectStatus(await close(session.id, 4, key), 200).body).toEqual(closed);
    expect(expectStatus(await close(session.id, 4), 409).body.code).toBe('ALREADY_CLOSED');
    const snapshot = await standings(session.id);
    expect(snapshot.source).toBe('snapshot');
    expect(table(snapshot.rows)).toEqual(['Ana 3 +11', 'Ben 1 +1', 'Cal 1 -5', 'Dee 1 -7']);

    expect(expectStatus(await correct(matchIds.get('R1') as string, [[21, 15], [21, 15]]), 409).body.code).toBe('SESSION_CLOSED');
    expect(expectStatus(await reopen(session.id, '  '), 422).body.code).toBe('REASON_REQUIRED');
    expect(expectStatus(await reopen(session.id, 'Game 2 of fixture 1 was misread'), 200).body).toMatchObject({ state: 'locked', snapshotCount: 1 });
    expect(expectStatus(await reopen(session.id, 'again'), 409).body.code).toBe('NOT_CLOSED');
    expectStatus(await correct(matchIds.get('R1') as string, [[21, 15], [21, 15]]), 200); // AB by 12 now
    expect(expectStatus(await close(session.id, 5), 200).body).toMatchObject({ state: 'closed', snapshotCount: 2 });
    const stored = await loadSession(ctxFor(), leagueId, session.id);
    expect(stored.snapshots).toHaveLength(2);
    expect(stored.snapshots[0].find((r) => r.personId === people.ana.personId)).toMatchObject({ won: 3, pointsDifference: 11 });
    // A close read before the last close and reopen is refused: it cannot replace snapshots it never saw (/hunt).
    expectStatus(await reopen(session.id, 'one more look'), 200);
    const stale = await loadSession(ctxFor(), leagueId, session.id); // locked, counter 5
    expectStatus(await close(session.id, 5), 200);
    expectStatus(await reopen(session.id, 'and again'), 200); // locked, counter 5 again: only the version differs
    await expect(closeSession(ctxFor(), stale, 5, [], () => () => undefined)).rejects.toMatchObject({ code: 'STALE_COUNTER' });
    const kept = await loadSession(ctxFor(), leagueId, session.id);
    expect(kept.snapshots).toHaveLength(3);
    expect(kept.ver).toBeGreaterThan(stale.ver);
    expectStatus(await close(session.id, 5), 200);
    const season = await standings();
    expect(season.rows[0]).toMatchObject({ personId: people.ana.personId, won: 3, pointsDifference: 17 });
  });

  it('the category and registration routes refuse league data (LEAGUE_CATEGORY)', async () => {
    const hidden = await h.runtime.deps.table.get(keys.category(leagueId, session.categoryId), { consistent: true });
    const patch = await h.call<Problem>('PATCH', `${base()}/categories/${session.categoryId}`, { token: owner.token, body: { name: 'Renamed' }, headers: cmd(Number(hidden?.ver)) });
    expect(expectStatus(patch, 409).body.code).toBe('LEAGUE_CATEGORY');
    expect(expectStatus(await h.call<Problem>('DELETE', `${base()}/categories/${session.categoryId}`, { token: owner.token, headers: cmd() }), 409).body.code).toBe('LEAGUE_CATEGORY');
    const register = await h.call<Problem>('POST', `${base()}/registrations`, { token: owner.token, body: { categoryId: session.categoryId, participantType: 'player', playerId: people.eve.playerId, status: 'approved' } });
    expect(expectStatus(register, 409).body.code).toBe('LEAGUE_CATEGORY');
    const sideId = `fx-${session.id}-G1-R1-A`;
    const swap = await h.call<Problem>('PATCH', `${base()}/registrations/${sideId}`, { token: owner.token, body: { playerId: people.eve.playerId }, headers: cmd(1) });
    expect(expectStatus(swap, 409).body.code).toBe('LEAGUE_CATEGORY');
    // Status changes, check-in, seeds and the check-in window refuse league data too.
    for (const [method, path, body] of [
      ['POST', `registrations/${sideId}/withdraw`, {}],
      ['POST', `registrations/${sideId}/approve`, undefined],
      ['PUT', `registrations/${sideId}/no-show`, undefined],
      ['PUT', `registrations/${sideId}/check-in`, {}],
      ['PUT', `categories/${session.categoryId}/seeds`, { seeds: [{ registrationId: sideId, seed: 1 }] }],
      ['PUT', `categories/${session.categoryId}/check-in-window`, { open: true }],
    ] as const) {
      const ver = path.startsWith('categories') ? Number(hidden?.ver) : 1;
      const res = await h.call<Problem>(method, `${base()}/${path}`, { token: owner.token, body, headers: cmd(ver) });
      expect(expectStatus(res, 409).body.code, path).toBe('LEAGUE_CATEGORY');
    }
  });

  it('after close, assign, call and start on a fixture answer SESSION_CLOSED', async () => {
    const created = expectStatus(await h.call<{ id: string; version: number }>('POST', `${base()}/courts`, { token: owner.token, body: { name: 'Court 9', number: 9 } }), 201).body;
    const court = created.id;
    const id = matchIds.get('R1') as string;
    const m = await getMatch(h, owner, leagueId, id);
    const assign = await h.call<Problem>('PUT', `${base()}/matches/${id}/court-assignment`, { token: owner.token, body: { courtId: court }, headers: cmd(m.version) });
    expect(expectStatus(assign, 409).body.code).toBe('SESSION_CLOSED');
    const start = await h.call<Problem>('POST', `${base()}/matches/${id}/start`, { token: owner.token, body: { courtId: court }, headers: cmd(m.version) });
    expect(expectStatus(start, 409).body.code).toBe('SESSION_CLOSED');
    const call = await h.call<Problem>('POST', `${base()}/courts/${court}/call`, { token: owner.token, body: { matchId: id }, headers: cmd(created.version) });
    expect(expectStatus(call, 409).body.code).toBe('SESSION_CLOSED');
    const replace = await h.call<Problem>('PUT', `${base()}/courts/${court}/call`, { token: owner.token, body: { matchId: id }, headers: cmd(created.version) });
    expect(expectStatus(replace, 409).body.code).toBe('SESSION_CLOSED');
  });

  it('fixture sides and the session category stay out of lists and the summary; bracket routes refuse it', async () => {
    const regs = expectStatus(await h.call<{ items: unknown[] }>('GET', `${base()}/registrations`, { token: owner.token }), 200).body;
    expect(regs.items).toHaveLength(0);
    const cats = expectStatus(await h.call<{ items: unknown[] }>('GET', `${base()}/categories`, { token: owner.token }), 200).body;
    expect(cats.items).toHaveLength(0);
    const summary = expectStatus(await h.call<{ registrations: number }>('GET', `${base()}/reports/summary`, { token: owner.token }), 200).body;
    expect(summary.registrations).toBe(0);
    const generate = await h.call<Problem>('POST', `${base()}/categories/${session.categoryId}/bracket`, { token: owner.token, body: {}, headers: cmd() });
    expect(expectStatus(generate, 409).body.code).toBe('LEAGUE_CATEGORY');
  });
});

describe('league re-lock, withdrawal and player view (spec 05, 5c)', () => {
  const DAY2 = '2031-03-02';
  let s2: Session;
  const ids = new Map<string, string>();
  const attend2 = async (who: keyof typeof people, disposition = 'present') =>
    expectStatus(await h.call<{ disposition: string }>('PUT', `${base()}/players/${people[who].playerId}/attendance`, { token: owner.token, body: { disposition, dateKey: DAY2 }, headers: cmd() }), 200).body;
  const unlock = (s: Session) => h.call<Session & Problem & { matchIds?: string[] }>('DELETE', `${base()}/league-sessions/${s.id}/lineup`, { token: owner.token, headers: cmd(s.version) });
  const detail = async () =>
    expectStatus(await h.call<{ session: Session; fixtures: { fixtureKey: string; incomplete?: boolean }[]; incomplete: { personId: string }[] }>('GET', `${base()}/league-sessions/${s2.id}`, { token: owner.token }), 200).body;
  const p = (...who: (keyof typeof people)[]): string[] => who.map((w) => people[w].personId);

  it('unlock is refused while a fixture is on court; a re-lock keeps started pairs and refuses changing them', async () => {
    s2 = expectStatus(await h.call<Session>('POST', `${base()}/league-sessions`, { token: owner.token, body: { name: 'Week 2', day: DAY2, startAt: `${DAY2}T18:00:00Z`, endAt: `${DAY2}T21:00:00Z` }, headers: cmd() }), 201).body;
    for (const who of ['ana', 'ben', 'cal', 'dee', 'eve'] as const) await attend2(who);
    s2 = expectStatus(await lock(s2, p('ana', 'ben', 'cal', 'dee')), 200).body;
    const created = await createSessionFixtures(ctxFor(), await loadSession(ctxFor(), leagueId, s2.id), await loadRoster(ctxFor(), leagueId));
    for (const [k, v] of created.matchIds) ids.set(k.split('-').slice(-1)[0], v);

    const court = expectStatus(await h.call<{ id: string }>('POST', `${base()}/courts`, { token: owner.token, body: { name: 'Court 2', number: 2 } }), 201).body.id;
    const r2 = await getMatch(h, owner, leagueId, ids.get('R2') as string);
    expectStatus(await h.call('POST', `${base()}/matches/${r2.id}/start`, { token: owner.token, body: { courtId: court }, headers: cmd(r2.version) }), 200);
    const busy = expectStatus(await unlock(s2), 409).body;
    expect(busy).toMatchObject({ code: 'FIXTURES_IN_PLAY', matchIds: [r2.id] });
    expectStatus(await complete(r2.id, [[15, 10], [15, 10]]), 200); // Week 2 pinned 15 points (step 2 changed the league rules)

    s2 = expectStatus(await unlock(s2), 200).body;
    expect(s2).toMatchObject({ state: 'open', lineup: p('ana', 'ben', 'cal', 'dee') });
    expect(expectStatus(await unlock(s2), 409).body.code).toBe('LINEUP_NOT_LOCKED');
    // A result is refused while the lineup is open.
    expect(expectStatus(await complete(ids.get('R1') as string, [[15, 10], [15, 10]]), 409).body.code).toBe('LINEUP_NOT_LOCKED');

    // Swapping Cal and Dee changes round 2 (AC v BD becomes AD v BC), which is final.
    const changed = expectStatus(await lock(s2, p('ana', 'ben', 'dee', 'cal')), 409).body as Problem & { fixtureKeys?: string[] };
    expect(changed).toMatchObject({ code: 'FIXTURE_STARTED', fixtureKeys: [`${s2.id}-G1-R2`] });
    // Swapping Ana and Ben keeps every pairing; Eve joins and is left over.
    s2 = expectStatus(await lock(s2, p('ben', 'ana', 'dee', 'cal', 'eve')), 200).body;
    expect(s2).toMatchObject({ state: 'locked', counter: 1 });
    expect((await detail()).incomplete.map((x) => x.personId)).toEqual(p('eve'));
  });

  it('a withdrawal marks the unplayed fixtures incomplete; they cannot be started; present again makes them playable', async () => {
    await attend2('dee', 'withdrawn');
    const d = await detail();
    expect(d.fixtures.map((f) => Boolean(f.incomplete))).toEqual([true, false, true]); // R2 is final
    const r3 = await getMatch(h, owner, leagueId, ids.get('R3') as string);
    const court = expectStatus(await h.call<{ id: string }>('POST', `${base()}/courts`, { token: owner.token, body: { name: 'Court 3', number: 3 } }), 201).body.id;
    const start = expectStatus(await h.call<Problem>('POST', `${base()}/matches/${r3.id}/start`, { token: owner.token, body: { courtId: court }, headers: cmd(r3.version) }), 409).body;
    expect(start).toMatchObject({ code: 'FIXTURE_INCOMPLETE', personIds: p('dee') });
    // They count for nobody: only round 2 is in the table.
    expect((await standings(s2.id)).rows.filter((r) => r.won > 0).map((r) => r.name.split(' ')[0]).sort()).toEqual(['Ana', 'Cal']);
    await attend2('dee', 'present');
    expect((await detail()).fixtures.some((f) => f.incomplete)).toBe(false);
  });

  it('the player view says lineup, standby and late for the caller only', async () => {
    const eve = await h.user('league-eve');
    const ana = await h.user('league-ana');
    for (const [user, who] of [[eve, 'eve'], [ana, 'ana']] as const) {
      await h.runtime.deps.table.put({ Item: { ...keys.userTournamentPlayer(user.id, leagueId, people[who].playerId), type: 'UserTournamentPlayer', userId: user.id, tournamentId: leagueId, playerId: people[who].playerId, linkedAt: h.clock.now().toISOString() } });
    }
    // A link row whose player record does not name the user (a stale index) shows nothing.
    const stray = await h.user('league-stray');
    await h.runtime.deps.table.put({ Item: { ...keys.userTournamentPlayer(stray.id, leagueId, people.ana.playerId), type: 'UserTournamentPlayer', userId: stray.id, tournamentId: leagueId, playerId: people.ana.playerId, linkedAt: h.clock.now().toISOString() } });
    for (const [user, who] of [[eve, 'eve'], [ana, 'ana']] as const) {
      await h.runtime.deps.table.update({ Key: keys.player(leagueId, people[who].playerId), UpdateExpression: 'SET userId = :u', ExpressionAttributeValues: { ':u': user.id } });
    }
    type Mine = { items: { session: { id: string; state: string; categoryId: string }; inLineup: boolean; standby: boolean; late: boolean }[] };
    const mine = async (user: TestUser) => expectStatus(await h.call<Mine>('GET', '/v1/me/league-sessions', { token: user.token }), 200).body.items;
    const eveWeek2 = (await mine(eve)).find((i) => i.session.id === s2.id);
    const anaWeek2 = (await mine(ana)).find((i) => i.session.id === s2.id);
    expect(anaWeek2).toMatchObject({ inLineup: true, standby: false, late: false });
    expect(anaWeek2?.session.categoryId).toBe((await loadSession(ctxFor(), leagueId, s2.id)).categoryId);
    expect(await mine(stray)).toEqual([]);
    // Eve is in the lineup but left over (no fixtures); Week 1 is closed and not today, so it is not listed.
    expect(eveWeek2).toMatchObject({ inLineup: true, standby: false });
    expect((await mine(eve)).map((i) => i.session.state)).not.toContain('closed');
    expect(expectStatus(await h.call<Mine>('GET', '/v1/me/league-sessions', { token: owner.token }), 200).body.items).toEqual([]);
  });
});
