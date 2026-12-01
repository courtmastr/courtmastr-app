// @vitest-environment node
// E6 bracket operations end to end through the HTTP shim: generation (SE/DE/RR/pools), reads with ETags, pool cut,
// pool -> elimination, levels and level brackets, deletion and regeneration (ARCH-02, COR-02/03, DDB 5.1-5.2).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness, type TestUser } from './support/harness';
import { cmd, completeWith, expectStatus, generate, playable, workspace, type BracketView, type MatchView } from './support/workspace';

let h: Harness;
let owner: TestUser;
let tournamentId: string;

beforeAll(async () => {
  h = await startHarness();
  owner = await h.user('bracket-owner');
  const orgId = await h.org(owner);
  tournamentId = (await h.tournament(owner, orgId)).id;
});

afterAll(async () => {
  await h.close();
});

const bracketPath = (categoryId: string, suffix = ''): string => `/v1/tournaments/${tournamentId}/categories/${categoryId}/bracket${suffix}`;

/** Completes every playable match of a scope (participant1 wins), repeating until nothing is left to play. */
const playOut = async (categoryId: string, path = bracketPath(categoryId)): Promise<BracketView> => {
  for (let guard = 0; guard < 20; guard += 1) {
    const bracket = expectStatus(await h.call<BracketView>('GET', path, { token: owner.token }), 200).body;
    const open = playable(bracket);
    if (open.length === 0) return bracket;
    // A total order of results (the lower registration id wins): pool play never ends in an unbreakable tie (PD-3).
    for (const m of open) expectStatus(await completeWith(h, owner, tournamentId, m, String(m.participant1Id) < String(m.participant2Id) ? 'participant1' : 'participant2'), 200);
  }
  throw new Error(`playOut did not finish for ${categoryId}`);
};

describe('single elimination', () => {
  it('generates a seeded bracket with BYEs as walkovers and exposes it with an ETag', async () => {
    const ws = await workspace(h, owner, tournamentId, 6, { seeded: true });
    const bracket = await generate(h, owner, ws);
    expect(bracket.stages).toHaveLength(1);
    expect(bracket.stages[0].type).toBe('single_elimination');
    expect(bracket.participants.map((p) => p.registrationId).sort()).toEqual([...ws.registrationIds].sort());
    // 8-slot bracket for 6 players: 2 BYEs in round 1 resolved as walkovers, winners advanced into round 2.
    const round1 = bracket.matches.filter((m) => m.round === 1);
    expect(round1).toHaveLength(4);
    const byes = round1.filter((m) => m.status === 'walkover');
    expect(byes).toHaveLength(2);
    for (const bye of byes) expect(bye.winnerId).toBe(bye.participant1Id ?? bye.participant2Id);
    // Seeds 1 and 2 get the BYEs.
    expect(byes.map((m) => m.winnerId).sort()).toEqual([ws.registrationIds[0], ws.registrationIds[1]].sort());

    const read = await h.call<BracketView>('GET', bracketPath(ws.categoryId), { token: owner.token });
    expectStatus(read, 200);
    expect(read.headers.get('etag')).toBe(`"${read.body.version}"`);
    const cached = await h.call('GET', bracketPath(ws.categoryId), { token: owner.token, headers: { 'if-none-match': `"${read.body.version}"` } });
    expect(cached.status).toBe(304);

    const again = await h.call('POST', bracketPath(ws.categoryId), { token: owner.token, body: {}, headers: cmd() });
    expect(again.status).toBe(409);
    expect((again.body as { code: string }).code).toBe('BRACKET_EXISTS');
  });

  it('replays a generation with the same Idempotency-Key instead of failing with BRACKET_EXISTS', async () => {
    const ws = await workspace(h, owner, tournamentId, 4);
    const headers = cmd();
    const first = await h.call<BracketView>('POST', bracketPath(ws.categoryId), { token: owner.token, body: { rngSeed: 'r' }, headers });
    expectStatus(first, 201);
    const replay = await h.call<BracketView>('POST', bracketPath(ws.categoryId), { token: owner.token, body: { rngSeed: 'r' }, headers });
    expectStatus(replay, 201);
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
    expect(replay.body.matches.map((m) => m.id)).toEqual(first.body.matches.map((m) => m.id));
  });

  it('advances winners through to the final and completes the category', async () => {
    const ws = await workspace(h, owner, tournamentId, 4, { seeded: true });
    await generate(h, owner, ws);
    const done = await playOut(ws.categoryId);
    const final = done.matches.find((m) => m.round === 2) as MatchView;
    expect(final.status).toBe('completed');
    expect(final.winnerId).toBe(ws.registrationIds[0]);
  });

  it('rejects a bracket with too few registrations (422) and unknown categories (404)', async () => {
    const ws = await workspace(h, owner, tournamentId, 1);
    const one = await h.call('POST', bracketPath(ws.categoryId), { token: owner.token, body: {}, headers: cmd() });
    expect(one.status).toBe(422);
    const missing = await h.call('POST', bracketPath('nope'), { token: owner.token, body: {}, headers: cmd() });
    expect(missing.status).toBe(404);
  });

  it('deletes a bracket (204), refuses with in-progress matches unless force, and can generate again', async () => {
    const ws = await workspace(h, owner, tournamentId, 4);
    const bracket = await generate(h, owner, ws);
    const m = playable(bracket)[0];
    expectStatus(await h.call('POST', `/v1/tournaments/${tournamentId}/matches/${m.id}/start`, { token: owner.token, body: {}, headers: cmd(m.version) }), 200);
    const refused = await h.call('DELETE', bracketPath(ws.categoryId), { token: owner.token, headers: cmd() });
    expect(refused.status).toBe(409);
    const stale = await h.call('DELETE', `${bracketPath(ws.categoryId)}?force=true`, { token: owner.token, headers: { ...cmd(), 'if-match': '"999"' } });
    expect(stale.status).toBe(412);
    const forced = await h.call('DELETE', `${bracketPath(ws.categoryId)}?force=true`, { token: owner.token, headers: cmd() });
    expect(forced.status).toBe(204);
    expect((await h.call('GET', bracketPath(ws.categoryId), { token: owner.token })).status).toBe(404);
    expect((await h.call('GET', `/v1/tournaments/${tournamentId}/matches/${m.id}`, { token: owner.token })).status).toBe(404);
    const regenerated = await generate(h, owner, ws);
    expect(regenerated.matches.map((x) => x.id)).not.toContain(m.id);
    const category = await h.call<{ status: string; stageId: string }>('GET', `/v1/tournaments/${tournamentId}/categories/${ws.categoryId}`, { token: owner.token });
    expect(category.body.status).toBe('active');
    expect(category.body.stageId).toBe(regenerated.stages[0].id);
  });
});

describe('double elimination and round robin', () => {
  it('generates double elimination with a losers bracket and a grand final', async () => {
    const ws = await workspace(h, owner, tournamentId, 4, { category: { format: 'double_elimination' } });
    const bracket = await generate(h, owner, ws);
    expect(bracket.matches.some((m) => m.isLosersBracket)).toBe(true);
    // 4 players: WB 2+1, LB 1+1, grand final 2 (double).
    expect(bracket.matches.length).toBeGreaterThanOrEqual(6);
    const done = await playOut(ws.categoryId);
    expect(done.matches.filter((m) => m.status === 'completed').length).toBeGreaterThanOrEqual(5);
  });

  describe('B-02: the grand-final reset is played only when the losers-bracket champion wins grand final 1', () => {
    const isFinals = (m: MatchView): boolean => (m.bracketPosition as { bracket: string }).bracket === 'finals';
    const grandFinals = (bracket: BracketView): [MatchView, MatchView] => {
      const finals = bracket.matches.filter(isFinals).sort((a, b) => a.round - b.round);
      expect(finals).toHaveLength(2);
      return [finals[0], finals[1]];
    };
    /** Plays the winners and losers brackets (participant1 wins) and returns the bracket with GF1 ready. */
    const untilGrandFinal = async (categoryId: string): Promise<BracketView> => {
      for (let guard = 0; guard < 20; guard += 1) {
        const bracket = expectStatus(await h.call<BracketView>('GET', bracketPath(categoryId), { token: owner.token }), 200).body;
        const open = playable(bracket).filter((m) => !isFinals(m));
        if (open.length === 0) return bracket;
        // A total order of results (the lower registration id wins): pool play never ends in an unbreakable tie (PD-3).
    for (const m of open) expectStatus(await completeWith(h, owner, tournamentId, m, String(m.participant1Id) < String(m.participant2Id) ? 'participant1' : 'participant2'), 200);
      }
      throw new Error('untilGrandFinal did not finish');
    };
    const view = async (categoryId: string): Promise<BracketView> => expectStatus(await h.call<BracketView>('GET', bracketPath(categoryId), { token: owner.token }), 200).body;
    const correct = async (m: MatchView, winner: 'participant1' | 'participant2'): Promise<void> => {
      const current = (await view(m.categoryId as string)).matches.find((x) => x.id === m.id) as MatchView;
      const scores = [1, 2].map((gameNumber) => (winner === 'participant1' ? { gameNumber, score1: 21, score2: 5 } : { gameNumber, score1: 5, score2: 21 }));
      expectStatus(await h.call('POST', `/v1/tournaments/${tournamentId}/matches/${m.id}/corrections`, { token: owner.token, body: { scores, reason: 'swap' }, headers: cmd(current.resultRevision as number) }), 200);
    };

    it('the winners-bracket champion wins GF1: GF2 is cancelled and refuses a result', async () => {
      const ws = await workspace(h, owner, tournamentId, 4, { category: { format: 'double_elimination' } });
      await generate(h, owner, ws);
      const [gf1] = grandFinals(await untilGrandFinal(ws.categoryId));
      expect(gf1.participant1Id && gf1.participant2Id).toBeTruthy();
      expectStatus(await completeWith(h, owner, tournamentId, gf1, 'participant1'), 200);
      const [done1, gf2] = grandFinals(await view(ws.categoryId));
      expect(done1).toMatchObject({ status: 'completed', winnerId: gf1.participant1Id });
      expect(gf2.status).toBe('cancelled');
      expect(playable(await view(ws.categoryId))).toEqual([]);
      const refused = await completeWith(h, owner, tournamentId, gf2, 'participant2');
      expect(refused.status).toBe(409);
      expect((refused.body as { code: string }).code).toBe('MATCH_FINAL');
    });

    it('the losers-bracket champion wins GF1: GF2 is played; corrections of GF1 cancel and reopen it', async () => {
      const ws = await workspace(h, owner, tournamentId, 4, { category: { format: 'double_elimination' } });
      await generate(h, owner, ws);
      const [gf1] = grandFinals(await untilGrandFinal(ws.categoryId));
      expectStatus(await completeWith(h, owner, tournamentId, gf1, 'participant2'), 200);
      let [, gf2] = grandFinals(await view(ws.categoryId));
      expect(gf2).toMatchObject({ status: 'scheduled', participant1Id: gf1.participant1Id, participant2Id: gf1.participant2Id });

      // GF1 corrected to a winners-bracket champion win: the reset is no longer needed ...
      await correct({ ...gf1, categoryId: ws.categoryId }, 'participant1');
      [, gf2] = grandFinals(await view(ws.categoryId));
      expect(gf2.status).toBe('cancelled');
      // ... and back again: it is a normal, playable match.
      await correct({ ...gf1, categoryId: ws.categoryId }, 'participant2');
      [, gf2] = grandFinals(await view(ws.categoryId));
      expect(gf2).toMatchObject({ status: 'scheduled', participant1Id: gf1.participant1Id, participant2Id: gf1.participant2Id, winnerId: null });

      expectStatus(await completeWith(h, owner, tournamentId, gf2, 'participant1'), 200);
      [, gf2] = grandFinals(await view(ws.categoryId));
      expect(gf2).toMatchObject({ status: 'completed', winnerId: gf1.participant1Id });
    });
  });

  it('generates a round robin where every pair plays once', async () => {
    const ws = await workspace(h, owner, tournamentId, 4, { category: { format: 'round_robin' } });
    const bracket = await generate(h, owner, ws);
    expect(bracket.matches).toHaveLength(6);
    const pairs = new Set(bracket.matches.map((m) => [m.participant1Id, m.participant2Id].sort().join('|')));
    expect(pairs.size).toBe(6);
  });
});

describe('pool play to elimination', () => {
  it('generates pools, previews the cut, refuses elimination while pools are incomplete, then builds it', async () => {
    const ws = await workspace(h, owner, tournamentId, 8, { category: { format: 'pool_to_elimination' }, seeded: true });
    const pools = await generate(h, owner, ws, { poolGroupCount: 2 });
    expect(pools.stages).toHaveLength(1);
    expect(pools.stages[0].type).toBe('round_robin');
    expect(new Set(pools.matches.map((m) => m.groupId)).size).toBe(2);
    expect(pools.matches).toHaveLength(12);

    const early = await h.call('POST', `/v1/tournaments/${tournamentId}/categories/${ws.categoryId}/elimination`, {
      token: owner.token,
      body: { qualifierCutMode: 'top_n_per_pool', qualifiersPerPool: 2 },
      headers: cmd(),
    });
    expect(early.status).toBe(409);

    // Pools can be regenerated before any pool match starts.
    const regen = await h.call<BracketView>('POST', bracketPath(ws.categoryId, '/pools/regenerate'), { token: owner.token, body: { poolGroupCount: 2, rngSeed: 'b' }, headers: cmd() });
    expectStatus(regen, 200);
    await playOut(ws.categoryId);
    const regenLate = await h.call('POST', bracketPath(ws.categoryId, '/pools/regenerate'), { token: owner.token, body: { poolGroupCount: 2 }, headers: cmd() });
    expect(regenLate.status).toBe(409);

    const preview = await h.call<{ qualifiedRegistrationIds: string[] }>('GET', `/v1/tournaments/${tournamentId}/categories/${ws.categoryId}/pool-cut?mode=top_n_per_pool&perPool=2`, {
      token: owner.token,
    });
    expectStatus(preview, 200);
    expect(preview.body.qualifiedRegistrationIds).toHaveLength(4);

    const elim = await h.call<BracketView>('POST', `/v1/tournaments/${tournamentId}/categories/${ws.categoryId}/elimination`, {
      token: owner.token,
      body: { qualifierCutMode: 'top_n_per_pool', qualifiersPerPool: 2 },
      headers: cmd(),
    });
    expectStatus(elim, 201);
    expect(elim.body.stages).toHaveLength(2);
    const elimStage = elim.body.stages.find((s) => s.type === 'single_elimination') as { id: string };
    const elimMatches = elim.body.matches.filter((m) => m.stageId === elimStage.id);
    expect(elimMatches).toHaveLength(3);
    const entrants = new Set(elimMatches.filter((m) => m.round === 1).flatMap((m) => [m.participant1Id, m.participant2Id]));
    expect([...entrants].sort()).toEqual([...preview.body.qualifiedRegistrationIds].sort());

    // A second elimination stage is refused; deleting it (204) allows a new cut.
    const twice = await h.call('POST', `/v1/tournaments/${tournamentId}/categories/${ws.categoryId}/elimination`, {
      token: owner.token,
      body: { qualifierCutMode: 'global_top_n', qualifierCount: 4 },
      headers: cmd(),
    });
    expect(twice.status).toBe(409);
    expect((await h.call('DELETE', `/v1/tournaments/${tournamentId}/categories/${ws.categoryId}/elimination`, { token: owner.token, headers: cmd() })).status).toBe(204);
    const again = await h.call<BracketView>('POST', `/v1/tournaments/${tournamentId}/categories/${ws.categoryId}/elimination`, {
      token: owner.token,
      body: { qualifierCutMode: 'global_top_n', qualifierCount: 4 },
      headers: cmd(),
    });
    expectStatus(again, 201);
    // Pool match ids are untouched by the elimination stage lifecycle.
    const poolIds = regen.body.matches.map((m) => m.id);
    expect(again.body.matches.filter((m) => poolIds.includes(m.id))).toHaveLength(12);
  });
});

describe('pool to knockout draw (T-08, PD-3)', () => {
  const eliminationPath = (categoryId: string) => `/v1/tournaments/${tournamentId}/categories/${categoryId}/elimination`;
  /** Pool membership (registration id -> pool group id) from the pool matches. */
  const poolsOf = (matches: readonly MatchView[]): Map<string, string> => {
    const out = new Map<string, string>();
    for (const m of matches) for (const p of [m.participant1Id, m.participant2Id]) if (p && m.groupId) out.set(p, m.groupId);
    return out;
  };

  it('crosses the pools in the semi-finals (A1 v B2, B1 v A2)', async () => {
    const ws = await workspace(h, owner, tournamentId, 8, { category: { format: 'pool_to_elimination' }, seeded: true });
    const pools = await generate(h, owner, ws, { poolGroupCount: 2 });
    await playOut(ws.categoryId);
    const elim = expectStatus(
      await h.call<BracketView>('POST', eliminationPath(ws.categoryId), { token: owner.token, body: { qualifierCutMode: 'top_n_per_pool', qualifiersPerPool: 2 }, headers: cmd() }),
      201,
    ).body;
    const pool = poolsOf(pools.matches);
    const stageId = (elim.stages.find((s) => s.type === 'single_elimination') as { id: string }).id;
    const semis = elim.matches.filter((m) => m.stageId === stageId && m.round === 1);
    expect(semis).toHaveLength(2);
    for (const semi of semis) expect(pool.get(semi.participant1Id as string)).not.toBe(pool.get(semi.participant2Id as string));
  });

  it('blocks a full three-way tie until the organizer chooses or draws lots, and audits the method', async () => {
    const ws = await workspace(h, owner, tournamentId, 8, { category: { format: 'pool_to_elimination' }, seeded: true });
    const pools = await generate(h, owner, ws, { poolGroupCount: 2 });
    const pool = poolsOf(pools.matches);
    const [groupA] = [...new Set(pool.values())].sort();
    const teamsA = [...pool].filter(([, g]) => g === groupA).map(([id]) => id).sort();
    const [p0, p1, p2] = teamsA;
    // Pool A: p0 beats p1, p1 beats p2, p2 beats p0 by the same score, and all three beat the fourth team.
    const cycleWinner = (m: MatchView): 'participant1' | 'participant2' => {
      const a = m.participant1Id as string;
      const b = m.participant2Id as string;
      const beats = (x: string, y: string) => (x === p0 && y === p1) || (x === p1 && y === p2) || (x === p2 && y === p0) || (teamsA.indexOf(y) === 3 && teamsA.indexOf(x) < 3);
      if (pool.get(a) !== groupA) return a < b ? 'participant1' : 'participant2';
      return beats(a, b) ? 'participant1' : 'participant2';
    };
    for (const m of pools.matches) expectStatus(await completeWith(h, owner, tournamentId, m, cycleWinner(m)), 200);

    const preview = expectStatus(
      await h.call<{ ties: { poolId: string; places: number; registrationIds: string[] }[] }>('GET', `/v1/tournaments/${tournamentId}/categories/${ws.categoryId}/pool-cut?mode=top_n_per_pool&perPool=2`, { token: owner.token }),
      200,
    ).body;
    expect(preview.ties).toHaveLength(1);
    const [tie] = preview.ties;
    expect(tie.places).toBe(2);
    expect([...tie.registrationIds].sort()).toEqual([p0, p1, p2]);

    const body = { qualifierCutMode: 'top_n_per_pool', qualifiersPerPool: 2 };
    const blocked = await h.call<{ code: string }>('POST', eliminationPath(ws.categoryId), { token: owner.token, body, headers: cmd() });
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe('UNRESOLVED_POOL_TIE');
    const wrong = await h.call('POST', eliminationPath(ws.categoryId), { token: owner.token, body: { ...body, tieResolutions: [{ poolId: tie.poolId, advancingRegistrationIds: [p0], method: 'organizer' }] }, headers: cmd() });
    expect(wrong.status).toBe(409);

    const elim = expectStatus(
      await h.call<BracketView>('POST', eliminationPath(ws.categoryId), {
        token: owner.token,
        body: { ...body, tieResolutions: [{ poolId: tie.poolId, advancingRegistrationIds: [p2, p1], method: 'lots' }] },
        headers: cmd(),
      }),
      201,
    ).body;
    const stageId = (elim.stages.find((s) => s.type === 'single_elimination') as { id: string }).id;
    const entrants = elim.matches.filter((m) => m.stageId === stageId && m.round === 1).flatMap((m) => [m.participant1Id, m.participant2Id]);
    expect(entrants).toContain(p1);
    expect(entrants).toContain(p2);
    expect(entrants).not.toContain(p0);
    const audit = await h.call<{ items: { action: string; description: string }[] }>('GET', `/v1/tournaments/${tournamentId}/audit-logs`, { token: owner.token });
    if (audit.status === 200) {
      expect(audit.body.items.find((a) => a.action === 'bracket.elimination_generated' && a.description.includes('drawn by lot'))).toBeDefined();
    }
  });

  it('R-03: a global cut through level teams asks too, and a pool tie it splits is settled with it', async () => {
    const ws = await workspace(h, owner, tournamentId, 8, { category: { format: 'pool_to_elimination' }, seeded: true });
    const pools = await generate(h, owner, ws, { poolGroupCount: 2 });
    const pool = poolsOf(pools.matches);
    const [groupA] = [...new Set(pool.values())].sort();
    const teamsA = [...pool].filter(([, g]) => g === groupA).map(([id]) => id).sort();
    const [p0, p1, p2] = teamsA;
    const cycleWinner = (m: MatchView): 'participant1' | 'participant2' => {
      const a = m.participant1Id as string;
      const b = m.participant2Id as string;
      const beats = (x: string, y: string) => (x === p0 && y === p1) || (x === p1 && y === p2) || (x === p2 && y === p0) || (teamsA.indexOf(y) === 3 && teamsA.indexOf(x) < 3);
      if (pool.get(a) !== groupA) return a < b ? 'participant1' : 'participant2';
      return beats(a, b) ? 'participant1' : 'participant2';
    };
    for (const m of pools.matches) expectStatus(await completeWith(h, owner, tournamentId, m, cycleWinner(m)), 200);
    // Pool A: p0, p1, p2 at 2-1, level on everything. Pool B: 3-0, 2-1, 1-2, 0-3. The global top 3 is B1 and two of
    // the four teams at 2-1 (three from pool A, one from pool B): one tie across pools.
    for (const mode of ['global_top_n', 'pool_first_global']) {
      const preview = expectStatus(
        await h.call<{ ties: { poolId: string; places: number; registrationIds: string[] }[] }>('GET', `/v1/tournaments/${tournamentId}/categories/${ws.categoryId}/pool-cut?mode=${mode}&count=3`, { token: owner.token }),
        200,
      ).body;
      expect(preview.ties.length).toBeGreaterThan(0);
      const blocked = await h.call<{ code: string }>('POST', eliminationPath(ws.categoryId), { token: owner.token, body: { qualifierCutMode: mode, qualifierCount: 3 }, headers: cmd() });
      expect(blocked.status).toBe(409);
      expect(blocked.body.code).toBe('UNRESOLVED_POOL_TIE');
    }
    const preview = expectStatus(
      await h.call<{ ties: { poolId: string; places: number; registrationIds: string[] }[] }>('GET', `/v1/tournaments/${tournamentId}/categories/${ws.categoryId}/pool-cut?mode=global_top_n&count=3`, { token: owner.token }),
      200,
    ).body;
    expect(preview.ties).toHaveLength(1);
    const [tie] = preview.ties;
    expect(tie.places).toBe(2);
    expect(tie.registrationIds).toHaveLength(4);
    for (const id of [p0, p1, p2]) expect(tie.registrationIds).toContain(id);
    const elim = expectStatus(
      await h.call<BracketView>('POST', eliminationPath(ws.categoryId), {
        token: owner.token,
        body: { qualifierCutMode: 'global_top_n', qualifierCount: 3, tieResolutions: [{ poolId: tie.poolId, advancingRegistrationIds: [p1, p2], method: 'organizer' }] },
        headers: cmd(),
      }),
      201,
    ).body;
    const stageId = (elim.stages.find((s) => s.type === 'single_elimination') as { id: string }).id;
    const entrants = elim.matches.filter((m) => m.stageId === stageId).flatMap((m) => [m.participant1Id, m.participant2Id]);
    expect(entrants).toContain(p1);
    expect(entrants).toContain(p2);
    expect(entrants).not.toContain(p0);
  });
});

describe('levels', () => {
  it('generates levels from pool results and a bracket per level in its own scope', async () => {
    const ws = await workspace(h, owner, tournamentId, 8, { category: { format: 'pool_to_elimination' }, seeded: true });
    await generate(h, owner, ws, { poolGroupCount: 2 });
    const levelsPath = `/v1/tournaments/${tournamentId}/categories/${ws.categoryId}/levels`;
    const early = await h.call('POST', levelsPath, { token: owner.token, body: { mode: 'pool_position', levelCount: 2, levelNames: ['Gold', 'Silver'] }, headers: cmd() });
    expect(early.status).toBe(409);
    await playOut(ws.categoryId);

    const mismatch = await h.call('POST', levelsPath, { token: owner.token, body: { mode: 'global_bands', levelCount: 2, levelNames: ['Gold'] }, headers: cmd() });
    expect(mismatch.status).toBe(422);
    const dry = await h.call<{ dryRun: boolean; assignments: unknown[] }>('POST', levelsPath, {
      token: owner.token,
      body: { mode: 'global_bands', levelCount: 2, levelNames: ['Gold', 'Silver'], dryRun: true },
      headers: cmd(),
    });
    expectStatus(dry, 200);
    expect(dry.body.dryRun).toBe(true);
    expect(expectStatus(await h.call<unknown[]>('GET', levelsPath, { token: owner.token }), 200).body).toEqual([]);

    const plan = await h.call<{ levels: { id: string; name: string; participantCount: number }[]; assignments: { registrationId: string; levelId: string }[] }>('POST', levelsPath, {
      token: owner.token,
      body: { mode: 'global_bands', levelCount: 2, levelNames: ['Gold', 'Silver'] },
      headers: cmd(),
    });
    expectStatus(plan, 200);
    expect(plan.body.levels.map((l) => l.participantCount)).toEqual([4, 4]);
    const listed = expectStatus(await h.call<{ id: string; name: string }[]>('GET', levelsPath, { token: owner.token }), 200).body;
    expect(listed.map((l) => l.name)).toEqual(['Gold', 'Silver']);

    const gold = listed[0].id;
    const levelBracketPath = `${levelsPath}/${gold}/bracket`;
    expect((await h.call('GET', levelBracketPath, { token: owner.token })).status).toBe(404);
    const levelBracket = await h.call<BracketView>('POST', levelBracketPath, { token: owner.token, body: {}, headers: cmd() });
    expectStatus(levelBracket, 201);
    expect(levelBracket.body.matches).toHaveLength(3);
    expect(levelBracket.body.matches.every((m) => m.levelId === gold)).toBe(true);
    const goldIds = plan.body.assignments.filter((a) => a.levelId === gold).map((a) => a.registrationId);
    expect(levelBracket.body.participants.map((p) => p.registrationId).sort()).toEqual(goldIds.sort());

    // Level brackets block regenerating levels and deleting the category bracket.
    const regen = await h.call('POST', levelsPath, { token: owner.token, body: { mode: 'global_bands', levelCount: 2, levelNames: ['A', 'B'] }, headers: cmd() });
    expect(regen.status).toBe(409);
    const del = await h.call('DELETE', bracketPath(ws.categoryId), { token: owner.token, headers: cmd() });
    expect(del.status).toBe(409);

    // Level matches are played in their own scope; the pool scope is untouched.
    const levelDone = await playOut(ws.categoryId, levelBracketPath);
    expect(levelDone.matches.every((m) => m.status === 'completed')).toBe(true);
    const levelMatches = expectStatus(await h.call<{ items: MatchView[] }>('GET', `/v1/tournaments/${tournamentId}/categories/${ws.categoryId}/matches?levelId=${gold}`, { token: owner.token }), 200).body;
    expect(levelMatches.items).toHaveLength(3);

    expect((await h.call('DELETE', levelBracketPath, { token: owner.token, headers: cmd() })).status).toBe(204);
    expect((await h.call('GET', levelBracketPath, { token: owner.token })).status).toBe(404);
  });
});

describe('levels and a category elimination stage are exclusive (CP-032)', () => {
  it('refuses to generate levels on a category that has an elimination stage (409 ELIMINATION_EXISTS)', async () => {
    const ws = await workspace(h, owner, tournamentId, 8, { category: { format: 'pool_to_elimination' }, seeded: true });
    await generate(h, owner, ws, { poolGroupCount: 2 });
    await playOut(ws.categoryId);
    const eliminationPath = `/v1/tournaments/${tournamentId}/categories/${ws.categoryId}/elimination`;
    const levelsPath = `/v1/tournaments/${tournamentId}/categories/${ws.categoryId}/levels`;
    const levelsBody = { mode: 'global_bands', levelCount: 2, levelNames: ['Gold', 'Silver'] };
    expectStatus(await h.call('POST', eliminationPath, { token: owner.token, body: { qualifierCutMode: 'top_n_per_pool', qualifiersPerPool: 2 }, headers: cmd() }), 201);

    const refused = await h.call('POST', levelsPath, { token: owner.token, body: levelsBody, headers: cmd() });
    expect(refused.status).toBe(409);
    expect((refused.body as { code: string }).code).toBe('ELIMINATION_EXISTS');
    expect(expectStatus(await h.call<unknown[]>('GET', levelsPath, { token: owner.token }), 200).body).toEqual([]);

    // Deleting the elimination stage lifts the refusal.
    expect((await h.call('DELETE', eliminationPath, { token: owner.token, headers: cmd() })).status).toBe(204);
    expectStatus(await h.call('POST', levelsPath, { token: owner.token, body: levelsBody, headers: cmd() }), 200);
  });

  it('refuses the reverse: no category elimination while a level has a bracket, no level bracket while the category has elimination', async () => {
    const ws = await workspace(h, owner, tournamentId, 8, { category: { format: 'pool_to_elimination' }, seeded: true });
    await generate(h, owner, ws, { poolGroupCount: 2 });
    await playOut(ws.categoryId);
    const eliminationPath = `/v1/tournaments/${tournamentId}/categories/${ws.categoryId}/elimination`;
    const levelsPath = `/v1/tournaments/${tournamentId}/categories/${ws.categoryId}/levels`;
    const eliminationBody = { qualifierCutMode: 'top_n_per_pool', qualifiersPerPool: 2 };
    const plan = expectStatus(await h.call<{ levels: { id: string }[] }>('POST', levelsPath, { token: owner.token, body: { mode: 'global_bands', levelCount: 2, levelNames: ['Gold', 'Silver'] }, headers: cmd() }), 200);
    const levelBracketPath = `${levelsPath}/${plan.body.levels[0]!.id}/bracket`;

    // Levels without brackets do not block elimination (levels cannot be deleted, so this must stay possible).
    expectStatus(await h.call('POST', eliminationPath, { token: owner.token, body: eliminationBody, headers: cmd() }), 201);
    const levelRefused = await h.call('POST', levelBracketPath, { token: owner.token, body: {}, headers: cmd() });
    expect(levelRefused.status).toBe(409);
    expect((levelRefused.body as { code: string }).code).toBe('ELIMINATION_EXISTS');

    expect((await h.call('DELETE', eliminationPath, { token: owner.token, headers: cmd() })).status).toBe(204);
    expectStatus(await h.call('POST', levelBracketPath, { token: owner.token, body: {}, headers: cmd() }), 201);
    const eliminationRefused = await h.call('POST', eliminationPath, { token: owner.token, body: eliminationBody, headers: cmd() });
    expect(eliminationRefused.status).toBe(409);
    expect((eliminationRefused.body as { code: string }).code).toBe('LEVEL_BRACKETS_EXIST');
  });
});

describe('limits', () => {
  it('refuses a stage above 200 matches with 422 BRACKET_TOO_LARGE (O18)', async () => {
    const ws = await workspace(h, owner, tournamentId, 21, { category: { format: 'round_robin' } });
    const res = await h.call('POST', bracketPath(ws.categoryId), { token: owner.token, body: {}, headers: cmd() });
    expect(res.status).toBe(422);
    expect((res.body as { code: string }).code).toBe('BRACKET_TOO_LARGE');
  });

  it('generates a large bracket through the bulk (leased) path', async () => {
    // 64 players: 63 matches plus their bracket records exceed one transaction, so the scope is flushed in bulk.
    const ws = await workspace(h, owner, tournamentId, 64);
    const bracket = await generate(h, owner, ws);
    expect(bracket.matches).toHaveLength(63);
    const read = expectStatus(await h.call<BracketView>('GET', bracketPath(ws.categoryId), { token: owner.token }), 200).body;
    expect(read.matches).toHaveLength(63);
    const items = await h.scanTable();
    const meta = items.find((i) => i.SK === `S#${ws.categoryId}#_#META`) as Record<string, unknown>;
    expect(meta.state).toBe('ready');
    expect(meta.lock).toBeUndefined();
  });
});
