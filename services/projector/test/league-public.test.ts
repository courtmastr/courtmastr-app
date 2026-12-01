// @vitest-environment node
// Spec 05: a public league publishes nothing about its sessions: no fixture match, no fixture-side participant, no
// session category, bracket or standings file, and no fixture in the schedule, live view or court board.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RequestContext } from '../../api/src/context';
import { createSessionFixtures } from '../../api/src/league/fixtures';
import { loadSession } from '../../api/src/league/session';
import { loadRoster } from '../../api/src/league/standings';
import { cmd, createPlayer, expectStatus } from '../../api/test/support/workspace';
import { startHarness, type Harness, type TestUser } from '../../api/test/support/harness';
import { buildReadModels, loadTournamentSource, validateReadModels } from '../src';

const DAY = '2026-12-05';
let h: Harness;
let owner: TestUser;
let leagueId: string;
let categoryId: string;
let matchIds: string[] = [];

beforeAll(async () => {
  h = await startHarness();
  owner = await h.user('league-public-owner');
  const orgId = await h.org(owner);
  leagueId = (await h.tournament(owner, orgId, { kind: 'league' })).id;
  expectStatus(await h.call('POST', `/v1/tournaments/${leagueId}/state-transitions`, { token: owner.token, body: { to: 'REG_OPEN' }, headers: cmd() }), 200);
  const persons: string[] = [];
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
});
