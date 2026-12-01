// @vitest-environment node
// E6 match commands end to end through the HTTP shim: court assignment and auto-assign, start, the scorePoint hot
// path (DDB 5.3), game and match completion with advancement and court release in one transaction (COR-01),
// walkovers, score replacement, corrections with downstream cascade (COR-08), resets, reads, lists and scheduling.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, uuid, type Harness, type TestUser } from './support/harness';
import { cmd, completeWith, createCourt, expectStatus, generate, getMatch, workspace, type BracketView, type MatchView } from './support/workspace';

interface ScoreResult {
  readonly match: MatchView;
  readonly gameCompleted: boolean;
  readonly gameCompletable: boolean;
  readonly matchCompleted: boolean;
  readonly advancedMatchIds?: string[];
}

interface Problem {
  readonly code: string;
  readonly lastSeq?: number;
  readonly matchIds?: string[];
  readonly affected?: { matchId: string; status: string }[];
  readonly blockers?: { code: string; soft: boolean; personId?: string | null; personName?: string | null; courtId?: string | null; courtName?: string | null }[];
  readonly [extra: string]: unknown;
}

let h: Harness;
let owner: TestUser;
let scorekeeper: TestUser;
let tournamentId: string;
let orgId: string;

beforeAll(async () => {
  h = await startHarness();
  owner = await h.user('match-owner');
  scorekeeper = await h.user('match-scorekeeper');
  orgId = await h.org(owner);
  // Short games keep the fixtures small: best of 3 to 5, win by 2, capped at 7.
  tournamentId = (await h.tournament(owner, orgId, { settings: { minRestTimeMinutes: 0, gamesPerMatch: 3, pointsToWin: 5, mustWinBy: 2, maxPoints: 7 } })).id;
  expectStatus(await h.addMember(owner, tournamentId, scorekeeper, 'scorekeeper'), 201);
});

afterAll(async () => {
  await h.close();
});

const matchPath = (matchId: string, suffix = ''): string => `/v1/tournaments/${tournamentId}/matches/${matchId}${suffix}`;

const point = (actor: TestUser, matchId: string, body: { seq: number; side: 'participant1' | 'participant2'; delta?: 1 | -1; gameNumber?: number }, key: string = uuid()) =>
  h.call<ScoreResult>('POST', matchPath(matchId, '/points'), {
    token: actor.token,
    body: { delta: 1, gameNumber: 1, ...body },
    headers: { 'idempotency-key': key },
  });

const assign = async (actor: TestUser, matchId: string, courtId: string, force?: boolean, overrideReason = force ? 'Referee approved' : undefined) => {
  const current = await getMatch(h, owner, tournamentId, matchId);
  return h.call<{ match: MatchView; court: { id: string; status: string; currentMatchId: string | null } }>('PUT', matchPath(matchId, '/court-assignment'), {
    token: actor.token,
    body: { courtId, ...(force !== undefined ? { force } : {}), ...(overrideReason !== undefined ? { overrideReason } : {}) },
    headers: cmd(current.version),
  });
};

const court = async (courtId: string): Promise<{ status: string; currentMatchId: string | null; version: number }> =>
  expectStatus(await h.call<{ status: string; currentMatchId: string | null; version: number }>('GET', `/v1/tournaments/${tournamentId}/courts/${courtId}`, { token: owner.token }), 200).body;

let courtCounter = 0;
const newCourt = (): Promise<string> => {
  courtCounter += 1;
  return createCourt(h, owner, tournamentId, courtCounter);
};

/** A 4-player single-elimination bracket: two semifinals and a final. */
const semis = async (): Promise<{ bracket: BracketView; semi1: MatchView; semi2: MatchView; final: MatchView }> => {
  const ws = await workspace(h, owner, tournamentId, 4, { seeded: true });
  const bracket = await generate(h, owner, ws);
  const [semi1, semi2] = bracket.matches.filter((m) => m.round === 1);
  const final = bracket.matches.find((m) => m.round === 2) as MatchView;
  return { bracket, semi1, semi2, final };
};

describe('court assignment', () => {
  it('assigns a court (ready), refuses a busy court, unassigns back to the queue, and releases on demand', async () => {
    const { semi1, semi2 } = await semis();
    const c1 = await newCourt();
    const queued = expectStatus(await h.call<{ items: MatchView[] }>('GET', `/v1/tournaments/${tournamentId}/matches?queued=true`, { token: owner.token }), 200).body;
    expect(queued.items.map((m) => m.id)).toEqual(expect.arrayContaining([semi1.id, semi2.id]));

    const ok = expectStatus(await assign(owner, semi1.id, c1), 200).body;
    expect(ok.match.status).toBe('ready');
    expect(ok.match.courtId).toBe(c1);
    expect(ok.court.currentMatchId).toBe(semi1.id);
    expect((await court(c1)).status).toBe('in_use');
    const queuedAfter = expectStatus(await h.call<{ items: MatchView[] }>('GET', `/v1/tournaments/${tournamentId}/matches?queued=true`, { token: owner.token }), 200).body;
    expect(queuedAfter.items.map((m) => m.id)).not.toContain(semi1.id);

    const busy = await assign(owner, semi2.id, c1);
    expect(busy.status).toBe(409);
    expect((busy.body as unknown as Problem).code).toBe('COURT_BUSY');

    const onCourt = await h.call<{ items: MatchView[] }>('GET', `/v1/tournaments/${tournamentId}/matches?courtId=${c1}`, { token: owner.token });
    expect(onCourt.body.items.map((m) => m.id)).toEqual([semi1.id]);

    const current = await getMatch(h, owner, tournamentId, semi1.id);
    const unassigned = await h.call<MatchView>('DELETE', matchPath(semi1.id, '/court-assignment'), { token: owner.token, headers: cmd(current.version) });
    expectStatus(unassigned, 200);
    expect(unassigned.body.status).toBe('scheduled');
    expect(unassigned.body.courtId).toBeNull();
    expect((await court(c1)).status).toBe('available');

    expectStatus(await assign(owner, semi2.id, c1), 200);
    const released = await h.call<{ status: string; currentMatchId: string | null }>('POST', `/v1/tournaments/${tournamentId}/courts/${c1}/release`, { token: owner.token, headers: cmd() });
    expectStatus(released, 200);
    expect(released.body.status).toBe('available');
    expect((await getMatch(h, owner, tournamentId, semi2.id)).status).toBe('scheduled');
  });

  it('PLAYER_BUSY is never overridable: the admin "Assign Anyway" cannot double-book a person (staging bug)', async () => {
    const ws = await workspace(h, owner, tournamentId, 3, { category: { format: 'round_robin' } });
    const bracket = await generate(h, owner, ws);
    const [a, b] = bracket.matches;
    const [c1, c2] = [await newCourt(), await newCourt()];
    expectStatus(await assign(owner, a.id, c1), 200);
    // Every pair of a 3-player round robin shares a player.
    const blocked = await assign(owner, b.id, c2);
    expect(blocked.status).toBe(409);
    const problem = blocked.body as unknown as Problem;
    expect(problem.code).toBe('PLAYER_BUSY');
    const busy = problem.blockers?.find((x) => x.code === 'PLAYER_BUSY');
    expect(busy).toMatchObject({ soft: false, courtId: c1 });
    expect(busy?.personId).toBeTruthy();
    expect(busy?.personName).toBeTruthy();
    expect(busy?.courtName).toBeTruthy();
    // The staging "Assign Anyway (Admin)": force with a reason by the owner. Still refused, nothing written.
    const forced = await assign(owner, b.id, c2, true);
    expect(forced.status).toBe(409);
    expect((forced.body as unknown as Problem).code).toBe('PLAYER_BUSY');
    expect((await getMatch(h, owner, tournamentId, b.id)).courtId ?? null).toBeNull();
    expect(expectStatus(await h.call<{ status: string }>('GET', `/v1/tournaments/${tournamentId}/courts/${c2}`, { token: owner.token }), 200).body.status).toBe('available');
  });

  it('an override needs a reason and organizer rights', async () => {
    const t = (await h.tournament(owner, orgId, { settings: { minRestTimeMinutes: 0, requireCheckIn: true } })).id;
    expectStatus(await h.addMember(owner, t, scorekeeper, 'scorekeeper'), 201);
    const ws = await workspace(h, owner, t, 4, { seeded: true });
    const [semi1, semi2] = (await generate(h, owner, ws)).matches.filter((m) => m.round === 1);
    const c = await createCourt(h, owner, t, 1);
    // Check-in is required (semi2's first entry checked in), so semi1's absent people are a soft NOT_CHECKED_IN.
    expectStatus(await h.call('PUT', `/v1/tournaments/${t}/registrations/${semi2.participant1Id}/check-in`, { token: owner.token, body: {}, headers: { ...cmd(), 'if-match': '"0"' } }), 200);
    const at = async (actor: TestUser, force?: boolean, overrideReason?: string) =>
      h.call('PUT', `/v1/tournaments/${t}/matches/${semi1.id}/court-assignment`, {
        token: actor.token,
        body: { courtId: c, ...(force !== undefined ? { force } : {}), ...(overrideReason !== undefined ? { overrideReason } : {}) },
        headers: cmd((await getMatch(h, owner, t, semi1.id)).version),
      });
    const blocked = await at(owner);
    expect(blocked.status).toBe(409);
    expect((blocked.body as unknown as Problem).code).toBe('NOT_CHECKED_IN');
    const noReason = await at(owner, true, '  ');
    expect(noReason.status).toBe(422);
    expect((noReason.body as unknown as Problem).code).toBe('OVERRIDE_REASON_REQUIRED');
    const notAllowed = await at(scorekeeper, true, 'Referee approved');
    expect(notAllowed.status).toBe(403);
    expect((notAllowed.body as unknown as Problem).code).toBe('FORCE_NOT_ALLOWED');
    const forced = expectStatus(await at(owner, true, 'Referee approved'), 200).body as { overriddenBlockers?: { code: string }[] };
    expect(forced.overriddenBlockers?.map((x) => x.code)).toContain('NOT_CHECKED_IN');
    const audit = (await h.scanTable()).filter((i) => i.action === 'match.court_assigned' && i.entityId === semi1.id);
    expect(audit.at(-1)?.metadata).toMatchObject({ overrideReason: 'Referee approved' });
  });

  it('starting a match on a court runs the assignment blockers: a player on another court is PLAYER_BUSY', async () => {
    const ws = await workspace(h, owner, tournamentId, 3, { category: { format: 'round_robin' } });
    const bracket = await generate(h, owner, ws);
    const [a, b] = bracket.matches;
    const [c1, c2] = [await newCourt(), await newCourt()];
    expectStatus(await assign(owner, a.id, c1), 200);
    const current = await getMatch(h, owner, tournamentId, b.id);
    const started = await h.call('POST', matchPath(b.id, '/start'), { token: owner.token, body: { courtId: c2 }, headers: cmd(current.version) });
    expect(started.status).toBe(409);
    expect((started.body as unknown as Problem).code).toBe('PLAYER_BUSY');
    expect((await getMatch(h, owner, tournamentId, b.id)).status).toBe(current.status);
    expect(expectStatus(await h.call<{ status: string }>('GET', `/v1/tournaments/${tournamentId}/courts/${c2}`, { token: owner.token }), 200).body.status).toBe('available');
  });

  it('requires If-Match and rejects a stale version (412)', async () => {
    const { semi1 } = await semis();
    const c = await newCourt();
    // The header is required by the contract: a missing one is 428 PRECONDITION_REQUIRED, as the spec documents.
    const missing = await h.call('PUT', matchPath(semi1.id, '/court-assignment'), { token: owner.token, body: { courtId: c }, headers: cmd() });
    expect(missing.status).toBe(428);
    expect(missing.headers.get('content-type')).toMatch(/^application\/problem\+json/);
    expect((missing.body as unknown as Problem).code).toBe('PRECONDITION_REQUIRED');
    const stale = await h.call('PUT', matchPath(semi1.id, '/court-assignment'), { token: owner.token, body: { courtId: c }, headers: cmd(semi1.version + 5) });
    expect(stale.status).toBe(412);
  });
});

describe('scoring hot path (DDB 5.3, COR-02, COR-05)', () => {
  it('applies points in seq order, replays duplicates, rejects gaps and stale seqs, and validates the score', async () => {
    const { semi1 } = await semis();
    const c = await newCourt();
    expectStatus(await assign(owner, semi1.id, c), 200);

    const key1 = uuid();
    const first = expectStatus(await point(scorekeeper, semi1.id, { seq: 1, side: 'participant1' }, key1), 200).body;
    expect(first.match.status).toBe('in_progress');
    expect(first.match.scores[0]).toMatchObject({ gameNumber: 1, score1: 1, score2: 0 });
    expect(first.match.lastSeq).toBe(1);

    // The same event again (outbox retry): 200 with the current state, flagged as a replay, nothing applied twice.
    const replay = await point(scorekeeper, semi1.id, { seq: 1, side: 'participant1' }, key1);
    expectStatus(replay, 200);
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
    expect(replay.body.match.scores[0].score1).toBe(1);

    // Another device's event for the same seq: SEQ_CONFLICT with lastSeq to rebase on.
    const conflict = await point(owner, semi1.id, { seq: 1, side: 'participant2' });
    expect(conflict.status).toBe(409);
    expect((conflict.body as unknown as Problem).code).toBe('SEQ_CONFLICT');
    expect((conflict.body as unknown as Problem).lastSeq).toBe(1);
    const gap = await point(scorekeeper, semi1.id, { seq: 3, side: 'participant1' });
    expect(gap.status).toBe(409);
    expect((gap.body as unknown as Problem).code).toBe('SEQ_CONFLICT');

    const wrongGame = await point(scorekeeper, semi1.id, { seq: 2, side: 'participant1', gameNumber: 2 });
    expect(wrongGame.status).toBe(409);
    expect((wrongGame.body as unknown as Problem).code).toBe('GAME_MISMATCH');
    const negative = await point(scorekeeper, semi1.id, { seq: 2, side: 'participant2', delta: -1 });
    expect(negative.status).toBe(422);
    expect((negative.body as unknown as Problem).code).toBe('SCORE_NEGATIVE');

    // Undo works and is just another event.
    const undo = expectStatus(await point(scorekeeper, semi1.id, { seq: 2, side: 'participant1', delta: -1 }), 200).body;
    expect(undo.match.scores[0].score1).toBe(0);

    // Bad Idempotency-Key format is a 400.
    const badKey = await h.call('POST', matchPath(semi1.id, '/points'), { token: scorekeeper.token, body: { seq: 3, side: 'participant1', delta: 1, gameNumber: 1 }, headers: { 'idempotency-key': 'nope' } });
    expect(badKey.status).toBe(400);

    // Score to 5-0: the game becomes completable and further points on it are refused.
    let seq = 2;
    let last: ScoreResult = undo;
    for (let i = 0; i < 5; i += 1) {
      seq += 1;
      last = expectStatus(await point(scorekeeper, semi1.id, { seq, side: 'participant1' }), 200).body;
    }
    expect(last.match.scores[0].score1).toBe(5);
    expect(last.gameCompletable).toBe(true);
    const beyond = await point(scorekeeper, semi1.id, { seq: seq + 1, side: 'participant1' });
    expect(beyond.status).toBe(422);
    expect((beyond.body as unknown as Problem).code).toBe('GAME_COMPLETABLE');
  });

  it('completes games server-side and the deciding game completes the match, advances the winner and frees the court', async () => {
    const { semi1, final } = await semis();
    const c = await newCourt();
    expectStatus(await assign(owner, semi1.id, c), 200);
    let seq = 0;
    const playGame = async (gameNumber: number): Promise<ScoreResult> => {
      let last: ScoreResult | null = null;
      for (let i = 0; i < 5; i += 1) {
        seq += 1;
        last = expectStatus(await point(scorekeeper, semi1.id, { seq, side: 'participant1', gameNumber }), 200).body;
      }
      return last as ScoreResult;
    };

    await playGame(1);
    const early = await h.call('POST', matchPath(semi1.id, '/games/complete'), { token: scorekeeper.token, body: { gameNumber: 2 }, headers: cmd((await getMatch(h, owner, tournamentId, semi1.id)).version) });
    expect(early.status).toBe(409);
    const g1 = await h.call<ScoreResult>('POST', matchPath(semi1.id, '/games/complete'), {
      token: scorekeeper.token,
      body: { gameNumber: 1 },
      headers: cmd((await getMatch(h, owner, tournamentId, semi1.id)).version),
    });
    expectStatus(g1, 200);
    expect(g1.body.gameCompleted).toBe(true);
    expect(g1.body.matchCompleted).toBe(false);
    expect(g1.body.match.scores).toHaveLength(2);
    expect(g1.body.match.scores[0]).toMatchObject({ isComplete: true, winnerId: semi1.participant1Id });

    await playGame(2);
    const g2 = await h.call<ScoreResult>('POST', matchPath(semi1.id, '/games/complete'), {
      token: scorekeeper.token,
      body: { gameNumber: 2 },
      headers: cmd((await getMatch(h, owner, tournamentId, semi1.id)).version),
    });
    expectStatus(g2, 200);
    expect(g2.body.matchCompleted).toBe(true);
    expect(g2.body.match.status).toBe('completed');
    expect(g2.body.match.winnerId).toBe(semi1.participant1Id);
    expect(g2.body.advancedMatchIds).toContain(final.id);

    // Advancement and court release were committed with the completion.
    const finalNow = await getMatch(h, owner, tournamentId, final.id);
    expect([finalNow.participant1Id, finalNow.participant2Id]).toContain(semi1.participant1Id);
    expect((await court(c)).status).toBe('available');
    expect((await getMatch(h, owner, tournamentId, semi1.id)).courtId).toBeNull();

    // A final match takes no more points.
    const late = await point(scorekeeper, semi1.id, { seq: seq + 1, side: 'participant2', gameNumber: 3 });
    expect(late.status).toBe(409);
    expect((late.body as unknown as Problem).code).toBe('MATCH_FINAL');
  });

  it('writes no idempotency record for points (the event id is deduplicated on the match)', async () => {
    const { semi2 } = await semis();
    const c = await newCourt();
    expectStatus(await assign(owner, semi2.id, c), 200);
    const key = uuid();
    expectStatus(await point(scorekeeper, semi2.id, { seq: 1, side: 'participant2' }, key), 200);
    const items = await h.scanTable();
    expect(items.filter((i) => String(i.PK).startsWith('IDEMP#') && String(i.PK).includes(key))).toEqual([]);
  });
});

describe('completion, walkover and scores (COR-01, SEC-03)', () => {
  it('completeMatch validates the scores and the winner, then advances', async () => {
    const { semi1, final } = await semis();
    const bad = await h.call('POST', matchPath(semi1.id, '/complete'), { token: owner.token, body: { scores: [{ gameNumber: 1, score1: 3, score2: 1 }] }, headers: cmd(semi1.version) });
    expect(bad.status).toBe(422);
    const undecided = await h.call('POST', matchPath(semi1.id, '/complete'), { token: owner.token, body: { scores: [{ gameNumber: 1, score1: 5, score2: 1 }] }, headers: cmd(semi1.version) });
    expect(undecided.status).toBe(422);
    const mismatch = await h.call('POST', matchPath(semi1.id, '/complete'), {
      token: owner.token,
      body: { scores: [{ gameNumber: 1, score1: 5, score2: 1 }, { gameNumber: 2, score1: 5, score2: 2 }], winnerId: semi1.participant2Id },
      headers: cmd(semi1.version),
    });
    expect(mismatch.status).toBe(422);
    expect((mismatch.body as Problem).code).toBe('WINNER_MISMATCH');
    const done = await h.call<ScoreResult>('POST', matchPath(semi1.id, '/complete'), {
      token: owner.token,
      body: { scores: [{ gameNumber: 1, score1: 5, score2: 1 }, { gameNumber: 2, score1: 1, score2: 5 }, { gameNumber: 3, score1: 7, score2: 6 }] },
      headers: cmd(semi1.version),
    });
    // 7-6 is decided by the cap (maxPoints 7) even without a two-point lead.
    expectStatus(done, 200);
    expect(done.body.match.winnerId).toBe(semi1.participant1Id);
    expect(done.body.advancedMatchIds).toContain(final.id);
    const twice = await h.call('POST', matchPath(semi1.id, '/complete'), { token: owner.token, body: {}, headers: cmd(done.body.match.version) });
    expect(twice.status).toBe(409);
  });

  it('SEC-03: a walkover or completion naming a non-participant winner is refused and nothing changes', async () => {
    const { semi1, semi2, final } = await semis();
    const outsider = semi2.participant1Id as string;
    const walkover = await h.call('POST', matchPath(semi1.id, '/walkover'), { token: scorekeeper.token, body: { winnerId: outsider, reason: 'no_show' }, headers: cmd(semi1.version) });
    expect(walkover.status).toBe(422);
    expect((walkover.body as Problem).code).toBe('INVALID_WINNER');
    const complete = await h.call('POST', matchPath(semi1.id, '/complete'), {
      token: owner.token,
      body: { scores: [{ gameNumber: 1, score1: 5, score2: 1 }, { gameNumber: 2, score1: 5, score2: 2 }], winnerId: outsider },
      headers: cmd(semi1.version),
    });
    expect(complete.status).toBe(422);
    expect((complete.body as Problem).code).toBe('INVALID_WINNER');
    const after = await getMatch(h, owner, tournamentId, semi1.id);
    expect(after.status).toBe('scheduled');
    expect(after.version).toBe(semi1.version);
    const finalAfter = await getMatch(h, owner, tournamentId, final.id);
    expect([finalAfter.participant1Id, finalAfter.participant2Id]).not.toContain(outsider);
  });

  it('records a walkover (scorekeeper allowed) and advances the winner', async () => {
    const { semi1, final } = await semis();
    const res = await h.call<ScoreResult>('POST', matchPath(semi1.id, '/walkover'), { token: scorekeeper.token, body: { winnerId: semi1.participant2Id, reason: 'injury' }, headers: cmd(semi1.version) });
    expectStatus(res, 200);
    expect(res.body.match.status).toBe('walkover');
    expect(res.body.match.winnerId).toBe(semi1.participant2Id);
    const finalNow = await getMatch(h, owner, tournamentId, final.id);
    expect([finalNow.participant1Id, finalNow.participant2Id]).toContain(semi1.participant2Id);
  });

  it('#281: a retirement keeps every game with play, including the game in play; it needs a point first', async () => {
    const { semi1 } = await semis();
    const early = await h.call<Problem>('POST', matchPath(semi1.id, '/walkover'), {
      token: scorekeeper.token,
      body: { winnerId: semi1.participant1Id, reason: 'injury', outcome: 'retired' },
      headers: cmd(semi1.version),
    });
    expect(early.status).toBe(422);
    expect(early.body.code).toBe('RETIREMENT_BEFORE_PLAY');
    const live = expectStatus(
      await h.call<ScoreResult>('PUT', matchPath(semi1.id, '/scores'), { token: owner.token, body: { scores: [{ gameNumber: 1, score1: 5, score2: 3 }, { gameNumber: 2, score1: 2, score2: 1 }] }, headers: cmd(semi1.version) }),
      200,
    );
    const res = expectStatus(
      await h.call<ScoreResult>('POST', matchPath(semi1.id, '/walkover'), {
        token: scorekeeper.token,
        body: { winnerId: semi1.participant1Id, reason: 'injury', outcome: 'retired' },
        headers: cmd(live.body.match.version),
      }),
      200,
    );
    expect(res.body.match.status).toBe('walkover');
    expect((res.body.match as MatchView & { outcome?: string; score?: string }).outcome).toBe('retired');
    expect((res.body.match as MatchView & { score?: string }).score).toBe('5-3, 2-1 ret.');
    expect(res.body.match.scores).toHaveLength(2);
  });

  it('#301: a shared-PIN scorer cannot enter a score sheet (manual entry) or record a walkover', async () => {
    const { semi1 } = await semis();
    await h.setPin(owner, tournamentId, 'scorekeeper', '480213');
    const pin = await h.volunteer(tournamentId, 'scorekeeper', '480213');
    const manual = await h.call<Problem>('PUT', matchPath(semi1.id, '/scores'), { token: pin, body: { scores: [{ gameNumber: 1, score1: 5, score2: 3 }] }, headers: cmd(semi1.version) });
    expect(manual.status).toBe(401);
    const sheet = await h.call<Problem>('POST', matchPath(semi1.id, '/complete'), {
      token: pin,
      body: { scores: [{ gameNumber: 1, score1: 5, score2: 1 }, { gameNumber: 2, score1: 5, score2: 2 }] },
      headers: cmd(semi1.version),
    });
    expect(sheet.status).toBe(403);
    expect(sheet.body.code).toBe('PIN_RALLY_ONLY');
    const walkover = await h.call<Problem>('POST', matchPath(semi1.id, '/walkover'), { token: pin, body: { winnerId: semi1.participant1Id, reason: 'no_show' }, headers: cmd(semi1.version) });
    // The walkover route does not accept a volunteer session at all.
    expect(walkover.status).toBe(401);
    expect((await getMatch(h, owner, tournamentId, semi1.id)).status).toBe('scheduled');
  });

  it('replaces live scores and completes through PUT /scores with complete=true', async () => {
    const { semi2 } = await semis();
    const live = await h.call<ScoreResult>('PUT', matchPath(semi2.id, '/scores'), { token: owner.token, body: { scores: [{ gameNumber: 1, score1: 5, score2: 3 }, { gameNumber: 2, score1: 2, score2: 1 }] }, headers: cmd(semi2.version) });
    expectStatus(live, 200);
    expect(live.body.match.scores).toHaveLength(2);
    expect(live.body.match.scores[0].isComplete).toBe(true);
    expect(live.body.match.scores[1].isComplete).toBe(false);
    expect(live.body.matchCompleted).toBe(false);
    const done = await h.call<ScoreResult>('PUT', matchPath(semi2.id, '/scores'), {
      token: owner.token,
      body: { scores: [{ gameNumber: 1, score1: 5, score2: 3 }, { gameNumber: 2, score1: 5, score2: 1 }], complete: true },
      headers: cmd(live.body.match.version),
    });
    expectStatus(done, 200);
    expect(done.body.match.status).toBe('completed');
  });

  it('replays a completion with the same Idempotency-Key', async () => {
    const { semi1 } = await semis();
    const headers = cmd(semi1.version);
    const body = { scores: [{ gameNumber: 1, score1: 5, score2: 1 }, { gameNumber: 2, score1: 5, score2: 2 }] };
    const first = await h.call<ScoreResult>('POST', matchPath(semi1.id, '/complete'), { token: owner.token, body, headers });
    expectStatus(first, 200);
    const again = await h.call<ScoreResult>('POST', matchPath(semi1.id, '/complete'), { token: owner.token, body, headers });
    expectStatus(again, 200);
    expect(again.headers.get('idempotent-replayed')).toBe('true');
    expect(again.body.match.version).toBe(first.body.match.version);
  });
});

describe('corrections and resets (COR-08, COR-09)', () => {
  it('corrects a score without changing the winner (no confirmation needed) and lists the revisions', async () => {
    const { semi1 } = await semis();
    const done = expectStatus(await completeWith(h, owner, tournamentId, semi1, 'participant1', 5), 200).body as unknown as ScoreResult;
    expect(done.match.resultRevision).toBe(1);
    const res = await h.call<{ match: MatchView; revision: { number: number; replaces: number | null } }>('POST', matchPath(semi1.id, '/corrections'), {
      token: owner.token,
      body: { scores: [{ gameNumber: 1, score1: 5, score2: 3 }, { gameNumber: 2, score1: 5, score2: 0 }], reason: 'typo on game 1' },
      headers: cmd(1),
    });
    expectStatus(res, 200);
    expect(res.body.match.corrected).toBe(true);
    expect(res.body.match.correctionCount).toBe(1);
    expect(res.body.match.resultRevision).toBe(2);
    expect(res.body.revision).toMatchObject({ number: 2, replaces: 1 });
    expect(res.body.match.scores[0]).toMatchObject({ score1: 5, score2: 3 });
    const list = expectStatus(await h.call<{ items: { number: number; reason?: string }[] }>('GET', matchPath(semi1.id, '/revisions'), { token: owner.token }), 200).body;
    expect(list.items.map((c) => [c.number, c.reason ?? null])).toEqual([[2, 'typo on game 1'], [1, null]]);
    // Scorekeepers cannot correct (organizer-only).
    const denied = await h.call('POST', matchPath(semi1.id, '/corrections'), { token: scorekeeper.token, body: { scores: [{ gameNumber: 1, score1: 5, score2: 0 }, { gameNumber: 2, score1: 5, score2: 0 }], reason: 'nope' }, headers: cmd(2) });
    expect(denied.status).toBe(403);
  });

  it('a winner change with a started downstream match needs the list confirmed, which resets the downstream subtree', async () => {
    const { semi1, semi2, final } = await semis();
    expectStatus(await completeWith(h, owner, tournamentId, semi1, 'participant1', 5), 200);
    expectStatus(await completeWith(h, owner, tournamentId, semi2, 'participant1', 5), 200);
    const finalReady = await getMatch(h, owner, tournamentId, final.id);
    const c = await newCourt();
    expectStatus(await assign(owner, final.id, c), 200);
    expectStatus(await point(scorekeeper, final.id, { seq: 1, side: 'participant1' }), 200);
    expect(finalReady.participant1Id ?? finalReady.participant2Id).toBeTruthy();

    const semiNow = await getMatch(h, owner, tournamentId, semi1.id);
    const flipped = { scores: [{ gameNumber: 1, score1: 1, score2: 5 }, { gameNumber: 2, score1: 2, score2: 5 }], reason: 'scores were swapped' };
    const blocked = await h.call('POST', matchPath(semi1.id, '/corrections'), { token: owner.token, body: flipped, headers: cmd(semiNow.resultRevision as number) });
    expect(blocked.status).toBe(409);
    expect((blocked.body as Problem).code).toBe('DOWNSTREAM_STARTED');
    expect((blocked.body as Problem).affected?.map((a) => [a.matchId, a.status])).toEqual([[final.id, 'in_progress']]);

    const cascaded = await h.call<{ match: MatchView; resetMatchIds: string[] }>('POST', matchPath(semi1.id, '/corrections'), {
      token: owner.token,
      body: { ...flipped, confirmedAffected: [final.id] },
      headers: cmd(semiNow.resultRevision as number),
    });
    expectStatus(cascaded, 200);
    expect(cascaded.body.match.winnerId).toBe(semi1.participant2Id);
    expect(cascaded.body.resetMatchIds).toContain(final.id);
    const finalAfter = await getMatch(h, owner, tournamentId, final.id);
    expect(finalAfter.status).toBe('scheduled');
    expect(finalAfter.scores).toEqual([expect.objectContaining({ gameNumber: 1, score1: 0, score2: 0 })]);
    expect([finalAfter.participant1Id, finalAfter.participant2Id]).toContain(semi1.participant2Id);
    expect([finalAfter.participant1Id, finalAfter.participant2Id]).not.toContain(semi1.participant1Id);
    expect((await court(c)).status).toBe('available');
  });

  it('resets an archived round-robin match and corrects round-robin winners without touching other matches', async () => {
    const ws = await workspace(h, owner, tournamentId, 3, { category: { format: 'round_robin' } });
    const bracket = await generate(h, owner, ws);
    for (const m of bracket.matches) expectStatus(await completeWith(h, owner, tournamentId, m, 'participant1', 5), 200);
    const first = await getMatch(h, owner, tournamentId, bracket.matches[0].id);
    const reset = await h.call<MatchView>('POST', matchPath(first.id, '/reset'), { token: owner.token, body: { reason: 'replay this one' }, headers: cmd(first.resultRevision as number) });
    expectStatus(reset, 200);
    expect(reset.body.status).toBe('scheduled');
    expectStatus(await completeWith(h, owner, tournamentId, first, 'participant2', 5), 200);
    expect((await getMatch(h, owner, tournamentId, first.id)).winnerId).toBe(first.participant2Id);
  });

  it('RESULTS_USED: a pool winner change after the elimination draw needs the organizer to choose', async () => {
    const ws = await workspace(h, owner, tournamentId, 4, { category: { format: 'pool_to_elimination' }, seeded: true });
    const pools = await generate(h, owner, ws, { poolGroupCount: 1 });
    // The lower registration id wins: a total order, so no pool ends in an unbreakable tie (PD-3).
    for (const m of pools.matches) expectStatus(await completeWith(h, owner, tournamentId, m, String(m.participant1Id) < String(m.participant2Id) ? 'participant1' : 'participant2', 5), 200);
    expectStatus(
      await h.call('POST', `/v1/tournaments/${tournamentId}/categories/${ws.categoryId}/elimination`, { token: owner.token, body: { qualifierCutMode: 'global_top_n', qualifierCount: 2 }, headers: cmd() }),
      201,
    );
    const m = await getMatch(h, owner, tournamentId, pools.matches[0].id);
    const res = await h.call('POST', matchPath(m.id, '/corrections'), {
      token: owner.token,
      body: { scores: [{ gameNumber: 1, score1: 0, score2: 5 }, { gameNumber: 2, score1: 0, score2: 5 }], reason: 'flip it' },
      headers: cmd(m.resultRevision as number),
    });
    expect(res.status).toBe(409);
    expect((res.body as Problem).code).toBe('RESULTS_USED');
    expect((res.body as Problem).choices).toEqual(['reopen_and_redraw', 'record_and_keep_draw']);
  });

  /**
   * Semis completed (participant1 wins), the final played to completion on a court, then semi1's winner corrected:
   * refused until the final is confirmed, and then the final goes back to not played holding the corrected winner (#121).
   */
  const correctAfterCompletedFinal = async (semi1: MatchView, semi2: MatchView, final: MatchView, levelId: string | null = null, choice: string | null = null): Promise<void> => {
    expectStatus(await completeWith(h, owner, tournamentId, semi1, 'participant1', 5), 200);
    expectStatus(await completeWith(h, owner, tournamentId, semi2, 'participant1', 5), 200);
    const c = await newCourt();
    expectStatus(await assign(owner, final.id, c), 200);
    expectStatus(await completeWith(h, owner, tournamentId, await getMatch(h, owner, tournamentId, final.id), 'participant1', 5), 200);
    expect((await getMatch(h, owner, tournamentId, final.id)).status).toBe('completed');

    const flipped = { scores: [{ gameNumber: 1, score1: 1, score2: 5 }, { gameNumber: 2, score1: 2, score2: 5 }], reason: 'semi scores were swapped' };
    const semiNow = await getMatch(h, owner, tournamentId, semi1.id);
    const blocked = await h.call('POST', matchPath(semi1.id, '/corrections'), { token: owner.token, body: flipped, headers: cmd(semiNow.resultRevision as number) });
    expect(blocked.status).toBe(409);
    expect((blocked.body as Problem).code).toBe('DOWNSTREAM_STARTED');
    expect((blocked.body as Problem).affected?.map((a) => a.matchId)).toEqual([final.id]);

    const corrected = await h.call<{ match: MatchView; resetMatchIds: string[] }>('POST', matchPath(semi1.id, '/corrections'), {
      token: owner.token,
      body: { ...flipped, choice: choice ?? undefined, confirmedAffected: [final.id] },
      headers: cmd(semiNow.resultRevision as number),
    });
    expectStatus(corrected, 200);
    expect(corrected.body.match.winnerId).toBe(semi1.participant2Id);
    expect(corrected.body.match.levelId ?? null).toBe(levelId);
    expect(corrected.body.resetMatchIds).toContain(final.id);
    // The final's result was voided: revision 2 of the final is a void.
    const finalRevisions = expectStatus(await h.call<{ items: { number: number; kind: string }[] }>('GET', matchPath(final.id, '/revisions'), { token: owner.token }), 200).body;
    expect(finalRevisions.items.map((r) => [r.number, r.kind])).toEqual([[2, 'void'], [1, 'official']]);
    // The final is back to not played, holds the corrected winner, and has no court.
    const finalAfter = await getMatch(h, owner, tournamentId, final.id);
    expect(finalAfter.levelId ?? null).toBe(levelId);
    expect(finalAfter.status).toBe('scheduled');
    expect(finalAfter.winnerId ?? null).toBeNull();
    expect(finalAfter.courtId ?? null).toBeNull();
    expect(finalAfter.scores).toEqual([expect.objectContaining({ gameNumber: 1, score1: 0, score2: 0 })]);
    expect([finalAfter.participant1Id, finalAfter.participant2Id]).toContain(semi1.participant2Id);
    expect([finalAfter.participant1Id, finalAfter.participant2Id]).not.toContain(semi1.participant1Id);
    expect((await court(c)).status).toBe('available');
    expect((await getMatch(h, owner, tournamentId, semi2.id)).winnerId).toBe(semi2.participant1Id);
    // The final can be played again.
    expectStatus(await completeWith(h, owner, tournamentId, finalAfter, 'participant2', 5), 200);
    const replayed = await getMatch(h, owner, tournamentId, final.id);
    expect(replayed.status).toBe('completed');
    expect(replayed.winnerId).toBe(finalAfter.participant2Id);
  };

  it('#121: cascades a semi correction over a completed final (single elimination)', async () => {
    const { semi1, semi2, final } = await semis();
    await correctAfterCompletedFinal(semi1, semi2, final);
  });

  it('#121: cascades a semi correction over a completed final (elimination stage of pool to elimination)', async () => {
    const ws = await workspace(h, owner, tournamentId, 8, { category: { format: 'pool_to_elimination' }, seeded: true });
    const pools = await generate(h, owner, ws, { poolGroupCount: 2 });
    // The lower registration id wins: a total order, so no pool ends in an unbreakable tie (PD-3).
    for (const m of pools.matches) expectStatus(await completeWith(h, owner, tournamentId, m, String(m.participant1Id) < String(m.participant2Id) ? 'participant1' : 'participant2', 5), 200);
    const elim = expectStatus(
      await h.call<BracketView>('POST', `/v1/tournaments/${tournamentId}/categories/${ws.categoryId}/elimination`, {
        token: owner.token,
        body: { qualifierCutMode: 'top_n_per_pool', qualifiersPerPool: 2 },
        headers: cmd(),
      }),
      201,
    ).body;
    const stageId = (elim.stages.find((s) => s.type === 'single_elimination') as { id: string }).id;
    const matches = elim.matches.filter((m) => m.stageId === stageId);
    const [semi1, semi2] = matches.filter((m) => m.round === 1);
    await correctAfterCompletedFinal(semi1, semi2, matches.find((m) => m.round === 2) as MatchView);
  });

  it('#121: corrects a winner inside a level bracket over a completed final, within the level scope only', async () => {
    const ws = await workspace(h, owner, tournamentId, 8, { category: { format: 'pool_to_elimination' }, seeded: true });
    const pools = await generate(h, owner, ws, { poolGroupCount: 2 });
    // The lower registration id wins: a total order, so no pool ends in an unbreakable tie (PD-3).
    for (const m of pools.matches) expectStatus(await completeWith(h, owner, tournamentId, m, String(m.participant1Id) < String(m.participant2Id) ? 'participant1' : 'participant2', 5), 200);
    const levelsPath = `/v1/tournaments/${tournamentId}/categories/${ws.categoryId}/levels`;
    expectStatus(await h.call('POST', levelsPath, { token: owner.token, body: { mode: 'global_bands', levelCount: 2, levelNames: ['Gold', 'Silver'] }, headers: cmd() }), 200);
    const gold = expectStatus(await h.call<{ id: string }[]>('GET', levelsPath, { token: owner.token }), 200).body[0].id;
    const level = expectStatus(await h.call<BracketView>('POST', `${levelsPath}/${gold}/bracket`, { token: owner.token, body: {}, headers: cmd() }), 201).body;
    const [semi1, semi2] = level.matches.filter((m) => m.round === 1);
    const poolsBefore = await Promise.all(pools.matches.map((m) => getMatch(h, owner, tournamentId, m.id)));
    await correctAfterCompletedFinal(semi1, semi2, level.matches.find((m) => m.round === 2) as MatchView, gold);
    // The pool scope is untouched.
    const poolsAfter = await Promise.all(pools.matches.map((m) => getMatch(h, owner, tournamentId, m.id)));
    expect(poolsAfter.map((m) => [m.id, m.winnerId, m.version])).toEqual(poolsBefore.map((m) => [m.id, m.winnerId, m.version]));
  });

  it('#121: cascades a winners-bracket correction over a played grand final (double elimination)', async () => {
    const ws = await workspace(h, owner, tournamentId, 4, { category: { format: 'double_elimination' }, seeded: true });
    await generate(h, owner, ws);
    const view = async (): Promise<BracketView> => expectStatus(await h.call<BracketView>('GET', `/v1/tournaments/${tournamentId}/categories/${ws.categoryId}/bracket`, { token: owner.token }), 200).body;
    const side = (m: MatchView): string => (m.bracketPosition as { bracket: string }).bracket;
    const open = (b: BracketView): MatchView[] => b.matches.filter((m) => m.participant1Id && m.participant2Id && m.status !== 'completed' && m.status !== 'walkover' && m.status !== 'cancelled');
    for (let guard = 0; guard < 20; guard += 1) {
      const next = open(await view());
      if (next.length === 0) break;
      for (const m of next) expectStatus(await completeWith(h, owner, tournamentId, m, 'participant1', 5), 200);
    }
    const played = await view();
    const [gf1] = played.matches.filter((m) => side(m) === 'finals').sort((a, b) => a.round - b.round);
    expect(gf1.status).toBe('completed');
    const wb1 = played.matches.find((m) => side(m) === 'winners' && m.round === 1) as MatchView;

    const flipped = { scores: [{ gameNumber: 1, score1: 1, score2: 5 }, { gameNumber: 2, score1: 2, score2: 5 }], reason: 'winners round 1 scores were swapped' };
    const blocked = await h.call('POST', matchPath(wb1.id, '/corrections'), { token: owner.token, body: flipped, headers: cmd(wb1.resultRevision as number) });
    expect(blocked.status).toBe(409);
    expect((blocked.body as Problem).code).toBe('DOWNSTREAM_STARTED');
    const confirmedAffected = ((blocked.body as Problem).affected ?? []).map((a) => a.matchId);
    const corrected = await h.call<{ match: MatchView; resetMatchIds: string[]; voidMatchIds: string[] }>('POST', matchPath(wb1.id, '/corrections'), {
      token: owner.token,
      body: { ...flipped, confirmedAffected },
      headers: cmd(wb1.resultRevision as number),
    });
    expectStatus(corrected, 200);
    expect(corrected.body.match.winnerId).toBe(wb1.participant2Id);
    expect([...corrected.body.resetMatchIds, ...corrected.body.voidMatchIds]).toContain(gf1.id);
    const after = await view();
    const gf1After = after.matches.find((m) => m.id === gf1.id) as MatchView;
    expect(gf1After.status).not.toBe('completed');
    expect(gf1After.winnerId ?? null).toBeNull();
    // The corrected winner moved on in the winners bracket; the old one dropped to the losers bracket.
    const wbFinal = after.matches.find((m) => side(m) === 'winners' && m.round === 2) as MatchView;
    expect([wbFinal.participant1Id, wbFinal.participant2Id]).toContain(wb1.participant2Id);
    expect([wbFinal.participant1Id, wbFinal.participant2Id]).not.toContain(wb1.participant1Id);
    // The bracket can be played out again to a grand final result.
    for (let guard = 0; guard < 20; guard += 1) {
      const next = open(await view()).filter((m) => side(m) !== 'finals' || m.round === 1);
      if (next.length === 0) break;
      for (const m of next) expectStatus(await completeWith(h, owner, tournamentId, m, 'participant1', 5), 200);
    }
    expect(((await view()).matches.find((m) => m.id === gf1.id) as MatchView).status).toBe('completed');
  });

  it('#121: resets a completed final, then a semi whose final was reset', async () => {
    const { semi1, semi2, final } = await semis();
    expectStatus(await completeWith(h, owner, tournamentId, semi1, 'participant1', 5), 200);
    expectStatus(await completeWith(h, owner, tournamentId, semi2, 'participant1', 5), 200);
    expectStatus(await completeWith(h, owner, tournamentId, await getMatch(h, owner, tournamentId, final.id), 'participant1', 5), 200);
    // A semi whose final is completed asks to confirm the final first.
    const semiDone = await getMatch(h, owner, tournamentId, semi1.id);
    const refused = await h.call('POST', matchPath(semi1.id, '/reset'), { token: owner.token, body: { reason: 'wrong match played' }, headers: cmd(semiDone.resultRevision as number) });
    expect(refused.status).toBe(409);
    expect((refused.body as Problem).code).toBe('DOWNSTREAM_STARTED');
    const finalDone = await getMatch(h, owner, tournamentId, final.id);
    const finalReset = await h.call<MatchView>('POST', matchPath(final.id, '/reset'), { token: owner.token, body: { reason: 'final replay' }, headers: cmd(finalDone.resultRevision as number) });
    expectStatus(finalReset, 200);
    expect(finalReset.body).toMatchObject({ status: 'scheduled', winnerId: null, resultRevision: 2 });
    const semiReset = await h.call<MatchView>('POST', matchPath(semi1.id, '/reset'), { token: owner.token, body: { reason: 'wrong match played' }, headers: cmd(semiDone.resultRevision as number) });
    expectStatus(semiReset, 200);
    expect(semiReset.body).toMatchObject({ status: 'scheduled', winnerId: null });
    const finalAfter = await getMatch(h, owner, tournamentId, final.id);
    expect([finalAfter.participant1Id, finalAfter.participant2Id]).not.toContain(semi1.participant1Id);
    expectStatus(await completeWith(h, owner, tournamentId, semiReset.body, 'participant2', 5), 200);
    const ready = await getMatch(h, owner, tournamentId, final.id);
    expect([ready.participant1Id, ready.participant2Id]).toContain(semi1.participant2Id);
    expectStatus(await completeWith(h, owner, tournamentId, ready, 'participant1', 5), 200);
    expect((await getMatch(h, owner, tournamentId, final.id)).status).toBe('completed');
  });

  it('resets a completed match (bracket reverted, winner removed downstream) and asks to confirm a started downstream match', async () => {
    const { semi1, semi2, final } = await semis();
    expectStatus(await completeWith(h, owner, tournamentId, semi1, 'participant1', 5), 200);
    const semiDone = await getMatch(h, owner, tournamentId, semi1.id);
    const reset = await h.call<MatchView>('POST', matchPath(semi1.id, '/reset'), { token: owner.token, body: { reason: 'wrong match played' }, headers: cmd(semiDone.resultRevision as number) });
    expectStatus(reset, 200);
    expect(reset.body.status).toBe('scheduled');
    expect(reset.body.winnerId).toBeNull();
    const finalAfter = await getMatch(h, owner, tournamentId, final.id);
    expect([finalAfter.participant1Id, finalAfter.participant2Id]).not.toContain(semi1.participant1Id);
    // seq keeps counting after a reset, so late events from before it stay stale.
    expect(reset.body.lastSeq).toBe(semiDone.lastSeq);

    expectStatus(await completeWith(h, owner, tournamentId, semi1, 'participant1', 5), 200);
    expectStatus(await completeWith(h, owner, tournamentId, semi2, 'participant1', 5), 200);
    expectStatus(await completeWith(h, owner, tournamentId, final, 'participant1', 5), 200);
    const semiAgain = await getMatch(h, owner, tournamentId, semi1.id);
    expect(semiAgain.resultRevision).toBe(3); // official, void, then the replay (no reason asked)
    const refused = await h.call('POST', matchPath(semi1.id, '/reset'), { token: owner.token, body: { reason: 'again' }, headers: cmd(3) });
    expect(refused.status).toBe(409);
    expect((refused.body as Problem).code).toBe('DOWNSTREAM_STARTED');
    const confirmed = await h.call<MatchView>('POST', matchPath(semi1.id, '/reset'), { token: owner.token, body: { reason: 'again', confirmedAffected: [final.id] }, headers: cmd(3) });
    expectStatus(confirmed, 200);
    expect(confirmed.body.resultRevision).toBe(4);
    expect((await getMatch(h, owner, tournamentId, final.id)).status).toBe('scheduled');
  });
});

describe('reads and lists', () => {
  it('getMatch has an ETag and never answers 304 (plan copies do not bump ver); lists filter by category and registration and paginate', async () => {
    const { bracket, semi1 } = await semis();
    const read = await h.call<MatchView>('GET', matchPath(semi1.id), { token: owner.token });
    expectStatus(read, 200);
    expect(read.headers.get('etag')).toBe(`"${read.body.version}"`);
    expect((await h.call('GET', matchPath(semi1.id), { token: owner.token, headers: { 'if-none-match': `"${read.body.version}"` } })).status).toBe(200);
    expect((await h.call('GET', matchPath('missing-match'), { token: owner.token })).status).toBe(404);

    const categoryId = bracket.categoryId as string;
    const byCategory = expectStatus(await h.call<{ items: MatchView[] }>('GET', `/v1/tournaments/${tournamentId}/categories/${categoryId}/matches`, { token: owner.token }), 200).body;
    expect(byCategory.items.map((m) => m.id).sort()).toEqual(bracket.matches.map((m) => m.id).sort());
    const paged = expectStatus(await h.call<{ items: MatchView[]; nextCursor: string | null }>('GET', `/v1/tournaments/${tournamentId}/matches?categoryId=${categoryId}&limit=2`, { token: owner.token }), 200).body;
    expect(paged.items).toHaveLength(2);
    expect(paged.nextCursor).not.toBeNull();
    const rest = expectStatus(await h.call<{ items: MatchView[]; nextCursor: string | null }>('GET', `/v1/tournaments/${tournamentId}/matches?categoryId=${categoryId}&limit=2&cursor=${paged.nextCursor}`, { token: owner.token }), 200).body;
    expect(rest.items).toHaveLength(1);
    expect(rest.nextCursor).toBeNull();

    const reg = semi1.participant1Id as string;
    const byReg = expectStatus(await h.call<{ items: MatchView[] }>('GET', `/v1/tournaments/${tournamentId}/matches?registrationId=${reg}`, { token: owner.token }), 200).body;
    expect(byReg.items.map((m) => m.id)).toEqual([semi1.id]);

    // Form-style array filters (style form, explode false): one value, several values, and a bad item (400).
    const scheduled = expectStatus(await h.call<{ items: MatchView[] }>('GET', `/v1/tournaments/${tournamentId}/categories/${categoryId}/matches?status=scheduled`, { token: owner.token }), 200).body;
    expect(scheduled.items.map((m) => m.id).sort()).toEqual(bracket.matches.filter((m) => m.status === 'scheduled').map((m) => m.id).sort());
    const either = expectStatus(await h.call<{ items: MatchView[] }>('GET', `/v1/tournaments/${tournamentId}/matches?categoryId=${categoryId}&status=scheduled,completed`, { token: owner.token }), 200).body;
    expect(either.items).toHaveLength(bracket.matches.filter((m) => m.status === 'scheduled' || m.status === 'completed').length);
    expect((await h.call('GET', `/v1/tournaments/${tournamentId}/matches?status=scheduled,bogus`, { token: owner.token })).status).toBe(400);
  });

  it('lists categories, courts and registrations with pagination', async () => {
    const ws = await workspace(h, owner, tournamentId, 3);
    const regs = expectStatus(await h.call<{ items: { id: string }[]; nextCursor: string | null }>('GET', `/v1/tournaments/${tournamentId}/registrations?categoryId=${ws.categoryId}&limit=2`, { token: owner.token }), 200).body;
    expect(regs.items).toHaveLength(2);
    expect(regs.nextCursor).not.toBeNull();
    const cats = expectStatus(await h.call<{ items: { id: string }[] }>('GET', `/v1/tournaments/${tournamentId}/categories?limit=100`, { token: owner.token }), 200).body;
    expect(cats.items.map((c) => c.id)).toContain(ws.categoryId);
    await newCourt();
    const courts = expectStatus(await h.call<{ items: { number: number }[] }>('GET', `/v1/tournaments/${tournamentId}/courts?limit=100`, { token: owner.token }), 200).body;
    const numbers = courts.items.map((c) => c.number);
    expect(numbers).toEqual([...numbers].sort((a, b) => a - b));
    const badCursor = await h.call('GET', `/v1/tournaments/${tournamentId}/courts?cursor=zzz`, { token: owner.token });
    expect(badCursor.status).toBe(400);
  });
});

describe('auto-assign and scheduling', () => {
  it('auto-assigns the next queued match to a released court when the tournament enables it', async () => {
    const orgId = await h.org(owner);
    const auto = (await h.tournament(owner, orgId, { settings: { autoAssignEnabled: true, gamesPerMatch: 1, pointsToWin: 5, mustWinBy: 1, maxPoints: 5 } })).id;
    const ws = await workspace(h, owner, auto, 4, { seeded: true });
    const bracket = await generate(h, owner, ws);
    const [s1, s2] = bracket.matches.filter((m) => m.round === 1);
    const c = await createCourt(h, owner, auto, 1);
    const current = await getMatch(h, owner, auto, s1.id);
    expectStatus(await h.call('PUT', `/v1/tournaments/${auto}/matches/${s1.id}/court-assignment`, { token: owner.token, body: { courtId: c }, headers: cmd(current.version) }), 200);
    const done = await h.call<ScoreResult>('POST', `/v1/tournaments/${auto}/matches/${s1.id}/complete`, {
      token: owner.token,
      body: { scores: [{ gameNumber: 1, score1: 5, score2: 2 }] },
      headers: cmd(current.version + 1),
    });
    expectStatus(done, 200);
    const next = await getMatch(h, owner, auto, s2.id);
    expect(next.courtId).toBe(c);
    expect(next.status).toBe('ready');
  });

  it('describes a finished match with the event and player names, never registration ids (#296)', async () => {
    const orgId = await h.org(owner);
    const t = (await h.tournament(owner, orgId, { settings: { gamesPerMatch: 1, pointsToWin: 5, mustWinBy: 1, maxPoints: 5 } })).id;
    const ws = await workspace(h, owner, t, 4, { seeded: true });
    const bracket = await generate(h, owner, ws);
    const [s1] = bracket.matches.filter((m) => m.round === 1);
    const current = await getMatch(h, owner, t, s1.id);
    expectStatus(await h.call('POST', `/v1/tournaments/${t}/matches/${s1.id}/complete`, {
      token: owner.token,
      body: { scores: [{ gameNumber: 1, score1: 2, score2: 5 }] },
      headers: cmd(current.version),
    }), 200);
    const audit = await h.call<{ items: { action: string; description: string }[] }>('GET', `/v1/tournaments/${t}/audit-logs?limit=100`, { token: owner.token });
    const entry = expectStatus(audit, 200).body.items.find((item) => item.action === 'match.completed');
    expect(entry?.description).toMatch(/ R1 M\d+ finished\. .+ beat .+ 5-2\.$/);
    expect(entry?.description).not.toContain(current.participant1Id as string);
    expect(entry?.description).not.toContain(current.participant2Id as string);
  });

  it('does not auto-assign a match the organizer put on hold', async () => {
    const orgId = await h.org(owner);
    const auto = (await h.tournament(owner, orgId, { settings: { autoAssignEnabled: true, gamesPerMatch: 1, pointsToWin: 5, mustWinBy: 1, maxPoints: 5 } })).id;
    const ws = await workspace(h, owner, auto, 4, { seeded: true });
    const bracket = await generate(h, owner, ws);
    const [s1, s2] = bracket.matches.filter((m) => m.round === 1);
    const c = await createCourt(h, owner, auto, 1);
    expectStatus(await h.call('PATCH', `/v1/tournaments/${auto}/settings`, { token: owner.token, body: { autoAssignHeldMatchIds: [s2.id] } }), 200);
    const current = await getMatch(h, owner, auto, s1.id);
    expectStatus(await h.call('PUT', `/v1/tournaments/${auto}/matches/${s1.id}/court-assignment`, { token: owner.token, body: { courtId: c }, headers: cmd(current.version) }), 200);
    const done = await h.call<ScoreResult>('POST', `/v1/tournaments/${auto}/matches/${s1.id}/complete`, {
      token: owner.token,
      body: { scores: [{ gameNumber: 1, score1: 5, score2: 2 }] },
      headers: cmd(current.version + 1),
    });
    expectStatus(done, 200);
    const held = await getMatch(h, owner, auto, s2.id);
    expect(held.courtId ?? null).toBeNull();
    expect(held.status).toBe('scheduled');
  });

  it('generates a draft schedule server-side (ARCH-05) and validates its inputs', async () => {
    const ws = await workspace(h, owner, tournamentId, 4, { category: { format: 'round_robin' } });
    const bracket = await generate(h, owner, ws);
    const [c1, c2] = [await newCourt(), await newCourt()];
    const body = { categoryIds: [ws.categoryId], courtIds: [c1, c2], startTime: '2026-12-05T09:00:00Z', matchDurationMinutes: 20, bufferMinutes: 0, minRestTimeMinutes: 0 };
    const res = await h.call<{ scheduleVersion: number; scheduledCount: number; unscheduled: unknown[] }>('POST', `/v1/tournaments/${tournamentId}/schedule`, { token: owner.token, body, headers: cmd() });
    expectStatus(res, 200);
    expect(res.body.scheduledCount).toBe(6);
    expect(res.body.unscheduled).toEqual([]);
    const planned = await Promise.all(bracket.matches.map((m) => getMatch(h, owner, tournamentId, m.id)));
    expect(planned.every((m) => m.scheduleStatus === 'draft' && m.scheduleVersion === res.body.scheduleVersion && typeof m.plannedStartAt === 'string')).toBe(true);
    // Two courts: no more than two matches start at the same time, and nobody plays two at once.
    const byStart = new Map<string, MatchView[]>();
    for (const m of planned) byStart.set(m.plannedStartAt as string, [...(byStart.get(m.plannedStartAt as string) ?? []), m]);
    for (const group of byStart.values()) {
      expect(group.length).toBeLessThanOrEqual(2);
      const players = group.flatMap((m) => [m.participant1Id, m.participant2Id]);
      expect(new Set(players).size).toBe(players.length);
    }
    const again = expectStatus(await h.call<{ scheduleVersion: number }>('POST', `/v1/tournaments/${tournamentId}/schedule`, { token: owner.token, body, headers: cmd() }), 200).body;
    // The same plan again changes nothing on the venue day, so its version stays.
    expect(again.scheduleVersion).toBe(res.body.scheduleVersion);

    // One venue day per run (spec 03).
    const twoDays = await h.call<{ code: string }>('POST', `/v1/tournaments/${tournamentId}/schedule`, { token: owner.token, body: { ...body, endTime: '2026-12-07T09:00:00Z' }, headers: cmd() });
    expect(twoDays.body.code).toBe('MULTI_DAY_NOT_SUPPORTED');
    const badWindow = await h.call('POST', `/v1/tournaments/${tournamentId}/schedule`, { token: owner.token, body: { ...body, endTime: '2026-12-05T08:00:00Z' }, headers: cmd() });
    expect(badWindow.status).toBe(422);
    const scorekeeperDenied = await h.call('POST', `/v1/tournaments/${tournamentId}/schedule`, { token: scorekeeper.token, body, headers: cmd() });
    expect(scorekeeperDenied.status).toBe(403);
  });
});
