// @vitest-environment node
// Spec 05, decision 5 proof: several two-entry single-elimination stages (league fixtures) in one category scope
// each give a normal match with no downstream, and the existing commands work on it: complete, correct, reset.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { RequestContext } from '../src/context';
import { addFixtureStage } from '../src/matches/bracket-service';
import { startHarness, type Harness, type TestUser } from './support/harness';
import { cmd, completeWith, expectStatus, getMatch, workspace } from './support/workspace';

let h: Harness;
let owner: TestUser;
let tournamentId: string;

beforeAll(async () => {
  h = await startHarness();
  owner = await h.user('league-proof-owner');
  const orgId = await h.org(owner);
  tournamentId = (await h.tournament(owner, orgId, { settings: { minRestTimeMinutes: 0, gamesPerMatch: 3, pointsToWin: 5, mustWinBy: 2, maxPoints: 7 } })).id;
});

afterAll(async () => {
  await h.close();
});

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

const matchPath = (matchId: string, suffix = ''): string => `/v1/tournaments/${tournamentId}/matches/${matchId}${suffix}`;

describe('league fixtures as one-match stages (spec 05 decision 5)', () => {
  it('a torn read of a concurrently created fixture (stage seen, match not yet) reloads instead of failing', async () => {
    const ws = await workspace(h, owner, tournamentId, 2);
    const [a, b] = ws.registrationIds;
    const m1 = await addFixtureStage(ctxFor(), { tournamentId, categoryId: ws.categoryId, name: 'fx-torn-G1-R1', registrationIds: [a, b] });
    const table = h.runtime.deps.table;
    const real = table.queryAll.bind(table);
    const spy = vi.spyOn(table, 'queryAll').mockImplementationOnce(async (...args: Parameters<typeof table.queryAll>) =>
      (await real(...args)).filter((item) => item.type !== 'MatchState'),
    );
    try {
      expect(await addFixtureStage(ctxFor(), { tournamentId, categoryId: ws.categoryId, name: 'fx-torn-G1-R1', registrationIds: [a, b] })).toBe(m1);
    } finally {
      spy.mockRestore();
    }
  });

  it('two fixture stages in one scope: each is one match with no downstream; complete, correct and reset work', async () => {
    const ws = await workspace(h, owner, tournamentId, 4);
    const [a, b, c, d] = ws.registrationIds;
    const m1 = await addFixtureStage(ctxFor(), { tournamentId, categoryId: ws.categoryId, name: 'fx-s1-G1-R1', registrationIds: [a, b] });
    const m2 = await addFixtureStage(ctxFor(), { tournamentId, categoryId: ws.categoryId, name: 'fx-s1-G1-R2', registrationIds: [c, d] });
    expect(m1).toBeTruthy();
    expect(m2).not.toBe(m1);
    // Idempotent by stage name.
    expect(await addFixtureStage(ctxFor(), { tournamentId, categoryId: ws.categoryId, name: 'fx-s1-G1-R1', registrationIds: [a, b] })).toBe(m1);

    const bracket = expectStatus(await h.call<{ matches: { id: string }[] }>('GET', `/v1/tournaments/${tournamentId}/categories/${ws.categoryId}/bracket`, { token: owner.token }), 200).body;
    expect(bracket.matches.map((m) => m.id).sort()).toEqual([m1, m2].sort());

    const first = await getMatch(h, owner, tournamentId, m1);
    expect([first.participant1Id, first.participant2Id]).toEqual([a, b]);
    expect(first.status).toBe('scheduled');
    expectStatus(await completeWith(h, owner, tournamentId, first, 'participant1', 5), 200);
    const done = await getMatch(h, owner, tournamentId, m1);
    expect(done).toMatchObject({ status: 'completed', winnerId: a, resultRevision: 1 });

    // Correct to the other winner: no downstream, so nothing asks.
    const flipped = { scores: [{ gameNumber: 1, score1: 1, score2: 5 }, { gameNumber: 2, score1: 2, score2: 5 }], reason: 'scores were swapped' };
    const corrected = expectStatus(await h.call<{ match: { winnerId: string; resultRevision: number }; resetMatchIds: string[] }>('POST', matchPath(m1, '/corrections'), { token: owner.token, body: flipped, headers: cmd(1) }), 200).body;
    expect(corrected.match).toMatchObject({ winnerId: b, resultRevision: 2 });
    expect(corrected.resetMatchIds).toEqual([]);

    // Reset the result: the match is playable again, the other fixture untouched.
    const reset = await h.call<{ status: string }>('POST', matchPath(m1, '/reset'), { token: owner.token, body: { reason: 'replay' }, headers: cmd(2) });
    expectStatus(reset, 200);
    const after = await getMatch(h, owner, tournamentId, m1);
    expect(after.status === 'ready' || after.status === 'scheduled').toBe(true);
    expect(after.winnerId ?? null).toBeNull();
    expect((await getMatch(h, owner, tournamentId, m2)).status).toBe('scheduled');
  });
});
