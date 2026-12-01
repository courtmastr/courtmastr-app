// @vitest-environment node
// Spec 05: a public league publishes nothing about its sessions: no fixture match, no fixture-side participant, no
// session category, bracket or standings file, and no fixture in the schedule, live view or court board.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RequestContext } from '../../api/src/context';
import { createSessionFixtures } from '../../api/src/league/fixtures';
import { loadSession } from '../../api/src/league/session';
import { loadRoster } from '../../api/src/league/standings';
import { cmd, createPlayer, expectStatus, getMatch } from '../../api/test/support/workspace';
import { startHarness, type Harness, type TestUser } from '../../api/test/support/harness';
import { buildReadModels, loadTournamentSource, validateReadModels } from '../src';

const DAY = '2026-12-05';
let h: Harness;
let owner: TestUser;
let leagueId: string;
let categoryId: string;
let matchIds: string[] = [];
let sessionId: string;
const persons: string[] = [];

beforeAll(async () => {
  h = await startHarness();
  owner = await h.user('league-public-owner');
  const orgId = await h.org(owner);
  leagueId = (await h.tournament(owner, orgId, { kind: 'league' })).id;
  expectStatus(await h.call('POST', `/v1/tournaments/${leagueId}/state-transitions`, { token: owner.token, body: { to: 'REG_OPEN' }, headers: cmd() }), 200);
  for (const name of ['Ana', 'Ben', 'Cal', 'Dee']) {
    const playerId = await createPlayer(h, owner, leagueId, name);
    persons.push(
      expectStatus(await h.call<{ personId: string }>('PUT', `/v1/tournaments/${leagueId}/players/${playerId}/attendance`, { token: owner.token, body: { disposition: 'present', dateKey: DAY }, headers: cmd() }), 200).body.personId,
    );
  }
  const session = expectStatus(
    await h.call<{ id: string; version: number; categoryId: string }>('POST', `/v1/tournaments/${leagueId}/league-sessions`, { token: owner.token, body: { name: 'Week 1', day: DAY, startAt: `${DAY}T18:00:00Z`, endAt: `${DAY}T21:00:00Z` }, headers: cmd() }),
    201,
  ).body;
  categoryId = session.categoryId;
  sessionId = session.id;
  expectStatus(await h.call('POST', `/v1/tournaments/${leagueId}/league-sessions/${session.id}/lineup`, { token: owner.token, body: { personIds: persons }, headers: cmd(session.version) }), 200);
  const ctx = { deps: h.runtime.deps, now: h.clock.now(), principal: { kind: 'user', sub: owner.sub, userId: owner.id }, authz: {}, ifMatch: null, idempotency: null, logger: h.logger } as unknown as RequestContext;
  matchIds = [...(await createSessionFixtures(ctx, await loadSession(ctx, leagueId, session.id), await loadRoster(ctx, leagueId))).matchIds.values()];
});

afterAll(async () => {
  await h.close();
});

describe('public read models of a league (spec 05)', () => {
  it('leave out every session category, fixture and fixture side', async () => {
    const source = await loadTournamentSource(h.runtime.deps.table, leagueId);
    if (!source) throw new Error('no source');
    expect(source.matches.map((m) => m.apiMatchId).sort()).toEqual([...matchIds].sort()); // the fixtures exist
    const files = buildReadModels(source, { now: new Date() });
    expect(validateReadModels(files)).toEqual([]);
    const text = JSON.stringify(files);
    for (const id of [categoryId, ...matchIds]) expect(text).not.toContain(id);
    expect(text).not.toContain('fx-');
    expect(files.some((f) => f.operationId === 'getPublicMatch' || f.operationId === 'getPublicParticipantSchedule' || f.operationId === 'getPublicBracket')).toBe(false);
  });

  it('a league writes its table (season and latest closed session) with names and numbers only (5c)', async () => {
    const empty = buildReadModels((await loadTournamentSource(h.runtime.deps.table, leagueId))!, { now: new Date() }).find((f) => f.operationId === 'getPublicLeagueStandings');
    expect(empty?.body).toMatchObject({ season: [], sessionsPlayed: 0, latestSession: null });
    const scores: [number, number][][] = [[[21, 18], [21, 18]], [[21, 19], [19, 21], [21, 18]], [[21, 19], [19, 21], [19, 21]]];
    for (const [i, id] of matchIds.entries()) {
      const m = await getMatch(h, owner, leagueId, id);
      expectStatus(await h.call('POST', `/v1/tournaments/${leagueId}/matches/${id}/complete`, { token: owner.token, body: { scores: scores[i].map(([score1, score2], g) => ({ gameNumber: g + 1, score1, score2 })) }, headers: cmd(m.version) }), 200);
    }
    const s = expectStatus(await h.call<{ counter: number }>('GET', `/v1/tournaments/${leagueId}/league-sessions/${sessionId}`, { token: owner.token }), 200).body as unknown as { session: { counter: number } };
    expectStatus(await h.call('POST', `/v1/tournaments/${leagueId}/league-sessions/${sessionId}/close`, { token: owner.token, body: { expectedCounter: s.session.counter }, headers: cmd() }), 200);

    const files = buildReadModels((await loadTournamentSource(h.runtime.deps.table, leagueId))!, { now: new Date() });
    expect(validateReadModels(files)).toEqual([]);
    const table = files.find((f) => f.operationId === 'getPublicLeagueStandings');
    expect(table?.key).toMatch(/^public\/t\/.+\/league-standings\.json$/);
    const body = table?.body as { season: { name: string; won: number; pointsDifference: number }[]; sessionsPlayed: number; latestSession: { name: string } };
    expect(body.season.map((r) => `${r.name.split(' ')[0]} ${r.won} ${r.pointsDifference}`)).toEqual(['Ana 2 7', 'Ben 2 5', 'Cal 2 -1', 'Dee 0 -11']);
    expect(body).toMatchObject({ sessionsPlayed: 1, latestSession: { name: 'Week 1' } });
    for (const p of persons) expect(JSON.stringify(body)).not.toContain(p);
    expect(files.find((f) => f.operationId === 'getPublicTournament')?.body).toMatchObject({ kind: 'league' });
  });

  it('empties the league table when the league stops being public (5c review)', async () => {
    const source = (await loadTournamentSource(h.runtime.deps.table, leagueId))!;
    for (const hidden of [{ ...source.tournament, archived: true }, { ...source.tournament, status: 'DRAFT' as typeof source.tournament.status }]) {
      const files = buildReadModels({ ...source, tournament: hidden }, { now: new Date() });
      expect(validateReadModels(files)).toEqual([]);
      const table = files.find((f) => f.operationId === 'getPublicLeagueStandings');
      expect(table?.body).toEqual({ tournamentId: leagueId, season: [], sessionsPlayed: 0, latestSession: null });
      expect(files.find((f) => f.operationId === 'getPublicTournament')).toBeUndefined();
    }
  });
});
