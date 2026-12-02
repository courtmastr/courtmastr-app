// @vitest-environment node
// Publish races (spec 05 5a-2, /hunt): publishLeagueFixtures reads the session once, then writes. Every write must
// hold that read (CP-193), so a close or an unlock landing in between refuses the publish instead of planning
// fixtures into a closed session or from a lineup that is no longer locked. RACE_RUNS runs per scenario (default 10).
// The fake's transactWrite waits a moment so the concurrent request reads first, and logs the commit order.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TransactItem } from '../src/data/table';
import { startHarness, type Harness, type TestUser } from './support/harness';
import { cmd, createPlayer, expectStatus } from './support/workspace';

const RUNS = Number(process.env.RACE_RUNS ?? 10);
const RACE_TIMEOUT = 15 * 60_000;

interface Session {
  id: string;
  version: number;
  counter: number;
}

let h: Harness;
let owner: TestUser;
let orgId: string;
let venueId: string;
let leagueId: string;
const personIds: string[] = [];
const playerIds: string[] = [];
/** Commit order of the writes this test cares about. */
const commits: string[] = [];
const violations: string[] = [];

const base = (): string => `/v1/tournaments/${leagueId}`;
const dayOf = (run: number, scenario: number): string => {
  const d = new Date(Date.UTC(2027, 0, 4 + run * 2 + scenario));
  return d.toISOString().slice(0, 10);
};
const ledgerVersion = async (day: string): Promise<number> =>
  expectStatus(await h.call<{ version: number }>('GET', `/v1/orgs/${orgId}/venues/${venueId}/days/${day}`, { token: owner.token }), 200).body.version;

beforeAll(async () => {
  const unlimited = ['publishLeagueFixtures', 'closeLeagueSession', 'unlockLeagueLineup', 'lockLeagueLineup', 'recordPlayerAttendance', 'createLeagueSession', 'getLeagueSession', 'getVenueDay', 'listTournamentPlayers'] as const;
  h = await startHarness({ rateLimitOverrides: Object.fromEntries(unlimited.map((op) => [op, null])) });
  owner = await h.user('league-publish-race-owner');
  orgId = await h.org(owner);
  venueId = expectStatus(await h.call<{ id: string }>('POST', `/v1/orgs/${orgId}/venues`, { token: owner.token, body: { name: 'Race Hall', timezone: 'UTC' }, headers: cmd() }), 201).body.id;
  expectStatus(await h.call('POST', `/v1/orgs/${orgId}/venues/${venueId}/courts`, { token: owner.token, body: { name: 'Court 1', number: 1 }, headers: cmd() }), 201);
  leagueId = (await h.tournament(owner, orgId, { name: 'Race League', kind: 'league', startDate: '2027-01-01T00:00:00.000Z', endDate: '2027-02-27T00:00:00.000Z', settings: { minRestTimeMinutes: 0 } })).id;
  expectStatus(await h.call('PUT', `${base()}/venue`, { token: owner.token, body: { venueId }, headers: cmd() }), 200);
  for (const name of ['Ana', 'Ben', 'Cal', 'Dee']) playerIds.push(await createPlayer(h, owner, leagueId, name));
  const players = expectStatus(await h.call<{ items: { id: string; globalPlayerId?: string }[] }>('GET', `${base()}/players?limit=100`, { token: owner.token }), 200).body.items;
  for (const id of playerIds) personIds.push(players.find((p) => p.id === id)?.globalPlayerId as string);

  const table = h.runtime.deps.table;
  const transactWrite = table.transactWrite.bind(table);
  table.transactWrite = async (items: readonly TransactItem[]): Promise<void> => {
    if (!process.env.DDB_ENDPOINT) await new Promise((resolve) => setTimeout(resolve, 5));
    await transactWrite(items);
    const text = JSON.stringify(items);
    if (text.includes('league.fixtures_published')) commits.push('publish');
    if (text.includes('league.session_closed')) commits.push('close');
    if (text.includes('league.lineup_unlocked')) commits.push('unlock');
  };
});

afterAll(async () => {
  console.info(`league publish races: ${RUNS} runs per scenario; ${violations.length} violations${violations.length > 0 ? `:\n${violations.join('\n')}` : ''}`);
  await h.close();
});

/** A locked session of the four on its own day. */
const lockedSession = async (day: string): Promise<Session> => {
  for (const p of playerIds) expectStatus(await h.call('PUT', `${base()}/players/${p}/attendance`, { token: owner.token, body: { disposition: 'present', dateKey: day }, headers: cmd() }), 200);
  const s = expectStatus(await h.call<Session>('POST', `${base()}/league-sessions`, { token: owner.token, body: { name: `Race ${day}`, day, startAt: `${day}T18:00:00Z`, endAt: `${day}T21:00:00Z` }, headers: cmd() }), 201).body;
  return expectStatus(await h.call<Session>('POST', `${base()}/league-sessions/${s.id}/lineup`, { token: owner.token, body: { personIds }, headers: cmd(s.version) }), 200).body;
};
const publish = async (s: Session, day: string) => h.call<{ code?: string }>('POST', `${base()}/league-sessions/${s.id}/fixtures`, { token: owner.token, body: {}, headers: cmd(await ledgerVersion(day)) });

describe('publish races (spec 05 5a-2)', () => {
  it(
    'publish with close: the fixtures are planned before the close, or the publish is refused',
    async () => {
      for (let run = 0; run < RUNS; run += 1) {
        const day = dayOf(run, 0);
        const s = await lockedSession(day);
        commits.length = 0;
        const [published, closed] = await Promise.all([publish(s, day), h.call<{ code?: string }>('POST', `${base()}/league-sessions/${s.id}/close`, { token: owner.token, body: { expectedCounter: s.counter }, headers: cmd() })]);
        const publishAfterClose = commits.indexOf('publish') > commits.indexOf('close') && commits.includes('close');
        const ok = closed.status === 200 && (published.status === 200 ? !publishAfterClose : [409, 412].includes(published.status));
        if (!ok) violations.push(`close run ${run}: publish ${published.status} ${published.body.code ?? ''}, close ${closed.status}, commits ${commits.join(',')}`);
      }
      expect(violations.filter((v) => v.startsWith('close'))).toEqual([]);
    },
    RACE_TIMEOUT,
  );

  it(
    'publish with unlock: the fixtures are planned while the lineup is locked, or the publish is refused',
    async () => {
      for (let run = 0; run < RUNS; run += 1) {
        const day = dayOf(run, 1);
        const s = await lockedSession(day);
        commits.length = 0;
        const [published, unlocked] = await Promise.all([publish(s, day), h.call<{ code?: string }>('DELETE', `${base()}/league-sessions/${s.id}/lineup`, { token: owner.token, headers: cmd(s.version) })]);
        const publishAfterUnlock = commits.includes('unlock') && commits.indexOf('publish') > commits.indexOf('unlock');
        const ok = unlocked.status === 200 && (published.status === 200 ? !publishAfterUnlock : [409, 412].includes(published.status));
        if (!ok) violations.push(`unlock run ${run}: publish ${published.status} ${published.body.code ?? ''}, unlock ${unlocked.status}, commits ${commits.join(',')}`);
      }
      expect(violations.filter((v) => v.startsWith('unlock'))).toEqual([]);
    },
    RACE_TIMEOUT,
  );
});
