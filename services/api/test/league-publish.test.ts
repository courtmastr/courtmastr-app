// @vitest-environment node
// Spec 05, PR 5a-2a: publishLeagueFixtures creates a locked session's fixtures and plans them on the league's courts
// through the venue-day ledger. League slots are owned `l:<league>`, the same token as the league's windows, so the
// planner keeps to those windows and an org release of a window still holding fixtures is refused.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RequestContext } from '../src/context';
import { loadRoster } from '../src/league/standings';
import { loadLedger } from '../src/schedule/ledger-store';
import { startHarness, type Harness, type TestUser } from './support/harness';
import { cmd, createPlayer, expectStatus, getMatch } from './support/workspace';

interface Session {
  id: string;
  version: number;
}
interface Published {
  fixtures: { key: string; matchId: string }[];
  incomplete: string[];
  unscheduled: { matchId: string; reason: string }[];
  venueDay: { version: number; windows: { id: string; courtId: string; own: boolean }[]; slots: { matchId: string; courtId: string; startAt: string }[] };
  code?: string;
  matchIds?: string[];
}

const DAY = '2026-12-05';
const at = (hhmm: string): string => `${DAY}T${hhmm}:00.000Z`; // the venue runs on UTC
let h: Harness;
let owner: TestUser;
let orgId: string;
let leagueId: string;
let venueId: string;
let courts: string[];
const personIds: string[] = [];

const base = (): string => `/v1/tournaments/${leagueId}`;
const orgDay = (): string => `/v1/orgs/${orgId}/venues/${venueId}/days/${DAY}`;
const ledgerVersion = async (): Promise<number> => (await loadLedger(h.runtime.deps.table, venueId, DAY)).ledger.version;
const newSession = async (name: string): Promise<Session> =>
  expectStatus(await h.call<Session>('POST', `${base()}/league-sessions`, { token: owner.token, body: { name, day: DAY, startAt: at('18:00'), endAt: at('21:00') }, headers: cmd() }), 201).body;
const publish = (sessionId: string, version: number | undefined, body: Record<string, unknown> = {}) =>
  h.call<Published>('POST', `${base()}/league-sessions/${sessionId}/fixtures`, { token: owner.token, body, headers: cmd(version) });

beforeAll(async () => {
  h = await startHarness();
  owner = await h.user('league-publish-owner');
  orgId = await h.org(owner);
  venueId = expectStatus(await h.call<{ id: string }>('POST', `/v1/orgs/${orgId}/venues`, { token: owner.token, body: { name: 'League Hall', timezone: 'UTC' }, headers: cmd() }), 201).body.id;
  for (const n of [1, 2]) expectStatus(await h.call('POST', `/v1/orgs/${orgId}/venues/${venueId}/courts`, { token: owner.token, body: { name: `Court ${n}`, number: n }, headers: cmd() }), 201);
  courts = expectStatus(await h.call<{ courts: { id: string; number: number }[] }>('GET', `/v1/orgs/${orgId}/venues/${venueId}`, { token: owner.token }), 200)
    .body.courts.sort((a, b) => a.number - b.number)
    .map((c) => c.id);
  leagueId = (await h.tournament(owner, orgId, { name: 'Tuesday League', kind: 'league', settings: { minRestTimeMinutes: 0 } })).id;
  expectStatus(await h.call('PUT', `${base()}/venue`, { token: owner.token, body: { venueId }, headers: cmd() }), 200);
  for (const name of ['Ana', 'Ben', 'Cal', 'Dee']) {
    const playerId = await createPlayer(h, owner, leagueId, name);
    expectStatus(await h.call('PUT', `${base()}/players/${playerId}/attendance`, { token: owner.token, body: { disposition: 'present', dateKey: DAY }, headers: cmd() }), 200);
    const roster = await loadRoster({ deps: h.runtime.deps } as unknown as RequestContext, leagueId);
    personIds.push(roster.personOfPlayer.get(playerId) as string);
  }
  // The league holds court 1 for the evening; a club holds court 2, so the league can only play on court 1.
  expectStatus(await h.call('POST', `${orgDay()}/windows`, { token: owner.token, body: { courtId: courts[0], startAt: at('18:00'), endAt: at('21:00'), holder: { kind: 'league', id: leagueId } }, headers: cmd(0) }), 200);
  expectStatus(await h.call('POST', `${orgDay()}/windows`, { token: owner.token, body: { courtId: courts[1], startAt: at('17:00'), endAt: at('22:00'), holder: { kind: 'external', name: 'River Club' } }, headers: cmd(1) }), 200);
});

afterAll(async () => {
  await h.close();
});

describe('publishLeagueFixtures (spec 05, 5a-2a)', () => {
  let session: Session;
  let published: Published;

  it('refuses a session whose lineup is not locked', async () => {
    session = await newSession('Week 1');
    expect(expectStatus(await publish(session.id, await ledgerVersion()), 409).body.code).toBe('LINEUP_NOT_LOCKED');
  });

  it('needs the ledger version, then plans the three fixtures one after another inside the league window', async () => {
    session = expectStatus(await h.call<Session>('POST', `${base()}/league-sessions/${session.id}/lineup`, { token: owner.token, body: { personIds }, headers: cmd(session.version) }), 200).body;
    expectStatus(await publish(session.id, undefined), 428);
    expectStatus(await publish(session.id, 99), 412);
    published = expectStatus(await publish(session.id, await ledgerVersion()), 200).body;
    expect(published.fixtures.map((f) => f.key)).toEqual([`${session.id}-G1-R1`, `${session.id}-G1-R2`, `${session.id}-G1-R3`]);
    expect(published.incomplete).toEqual([]);
    expect(published.unscheduled).toEqual([]);
    const slots = published.venueDay.slots.filter((s) => published.fixtures.some((f) => f.matchId === s.matchId));
    // 30-minute matches with the default 5-minute court break between them.
    expect(slots.map((s) => [s.courtId, s.startAt]).sort()).toEqual([
      [courts[0], at('18:00')],
      [courts[0], at('18:35')],
      [courts[0], at('19:10')],
    ]);
    // The league sees its own window as its own.
    expect(published.venueDay.windows.find((w) => w.courtId === courts[0])?.own).toBe(true);
    const ledger = (await loadLedger(h.runtime.deps.table, venueId, DAY)).ledger;
    expect(published.fixtures.map((f) => ledger.slots[f.matchId]?.owner)).toEqual([`l:${leagueId}`, `l:${leagueId}`, `l:${leagueId}`]);
  });

  it('a retry finds the same fixtures and changes nothing', async () => {
    const version = await ledgerVersion();
    const again = expectStatus(await publish(session.id, version), 200).body;
    expect(again.fixtures).toEqual(published.fixtures);
    expect(await ledgerVersion()).toBe(version);
  });

  it('the org cannot release the league window while fixtures are planned inside it', async () => {
    const window = (await loadLedger(h.runtime.deps.table, venueId, DAY)).ledger.windows.find((w) => w.courtId === courts[0])!;
    const refused = expectStatus(await h.call<Published>('DELETE', `${orgDay()}/windows/${window.id}`, { token: owner.token, headers: cmd(await ledgerVersion()) }), 409).body;
    expect(refused.code).toBe('OUTSIDE_WINDOW');
    expect([...(refused.matchIds ?? [])].sort()).toEqual(published.fixtures.map((f) => f.matchId).sort());
  });

  it('copies the plan onto each fixture match', async () => {
    const match = expectStatus(await h.call<{ plannedStartAt?: string; plannedCourtId?: string }>('GET', `${base()}/matches/${published.fixtures[0]!.matchId}`, { token: owner.token }), 200).body;
    expect(match).toMatchObject({ plannedStartAt: at('18:00'), plannedCourtId: courts[0] });
  });

  it('after a re-lock that reorders the lineup, publishing again gives the unstarted fixtures their new pairs', async () => {
    const [r1, r2, r3] = published.fixtures.map((f) => f.matchId);
    const m1 = await getMatch(h, owner, leagueId, r1!);
    expectStatus(await h.call('POST', `${base()}/matches/${r1}/complete`, { token: owner.token, body: { scores: [{ gameNumber: 1, score1: 21, score2: 15 }, { gameNumber: 2, score1: 21, score2: 15 }] }, headers: cmd(m1.version) }), 200);
    const read = async () =>
      expectStatus(await h.call<{ session: Session; fixtures: { matchId: string; sideA: { personId: string }[]; sideB: { personId: string }[] }[] }>('GET', `${base()}/league-sessions/${session.id}`, { token: owner.token }), 200).body;
    const opened = expectStatus(await h.call<Session>('DELETE', `${base()}/league-sessions/${session.id}/lineup`, { token: owner.token, headers: cmd((await read()).session.version) }), 200).body;
    const [ana, ben, cal, dee] = personIds;
    // Ana, Ben, Dee, Cal: round 1 stays AB v DC; round 2 becomes AD v BC and round 3 AC v BD.
    expectStatus(await h.call('POST', `${base()}/league-sessions/${session.id}/lineup`, { token: owner.token, body: { personIds: [ana, ben, dee, cal] }, headers: cmd(opened.version) }), 200);
    const again = expectStatus(await publish(session.id, await ledgerVersion()), 200).body;
    expect(again.fixtures.map((f) => f.matchId)).toEqual([r1, r2, r3]);
    const pairs = (await read()).fixtures.map((f) => [f.sideA.map((p) => p.personId).sort(), f.sideB.map((p) => p.personId).sort()]);
    expect(pairs[1]).toEqual([[ana, dee].sort(), [ben, cal].sort()]);
    expect(pairs[2]).toEqual([[ana, cal].sort(), [ben, dee].sort()]);
    // Round 1 is final and keeps its sides (the same two pairs either way).
    expect(pairs[0]!.flat().sort()).toEqual([ana, ben, cal, dee].sort());
  });
});
