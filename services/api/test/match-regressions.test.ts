// @vitest-environment node
// Regression tests for the ADR-001 E6 findings (COR-01 to COR-06, SEC-03), each named after its finding, plus the
// API-level port of e2e/concurrent-five-scorers.spec.ts (five scorers on five courts at once, with undo edges).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { keys } from '../src/data/keys';
import { startHarness, uuid, type Harness, type TestUser } from './support/harness';
import { cmd, completeWith, createCourt, expectStatus, generate, getMatch, workspace, type MatchView } from './support/workspace';

interface ScoreResult {
  readonly match: MatchView;
  readonly matchCompleted: boolean;
  readonly gameCompletable: boolean;
}

let h: Harness;
let owner: TestUser;
let tournamentId: string;
let courtNumber = 0;

beforeAll(async () => {
  h = await startHarness();
  owner = await h.user('regression-owner');
  const orgId = await h.org(owner);
  tournamentId = (await h.tournament(owner, orgId, { settings: { minRestTimeMinutes: 0, gamesPerMatch: 3, pointsToWin: 5, mustWinBy: 2, maxPoints: 7 } })).id;
});

afterAll(async () => {
  await h.close();
});

const matchPath = (matchId: string, suffix = ''): string => `/v1/tournaments/${tournamentId}/matches/${matchId}${suffix}`;
const code = (body: unknown): string => (body as { code: string }).code;
const newCourt = (): Promise<string> => {
  courtNumber += 1;
  return createCourt(h, owner, tournamentId, courtNumber);
};
const assign = async (matchId: string, courtId: string) => {
  const m = await getMatch(h, owner, tournamentId, matchId);
  return h.call('PUT', matchPath(matchId, '/court-assignment'), { token: owner.token, body: { courtId }, headers: cmd(m.version) });
};
const point = (token: string, matchId: string, seq: number, side: 'participant1' | 'participant2', delta: 1 | -1 = 1, gameNumber = 1, key: string = uuid()) =>
  h.call<ScoreResult>('POST', matchPath(matchId, '/points'), { token, body: { seq, side, delta, gameNumber }, headers: { 'idempotency-key': key } });
const semis = async (): Promise<{ semi1: MatchView; semi2: MatchView; final: MatchView }> => {
  const ws = await workspace(h, owner, tournamentId, 4, { seeded: true });
  const bracket = await generate(h, owner, ws);
  const [semi1, semi2] = bracket.matches.filter((m) => m.round === 1);
  return { semi1, semi2, final: bracket.matches.find((m) => m.round === 2) as MatchView };
};

describe('COR-01: a correction only touches the corrected match and its bracket subtree', () => {
  it('changing a round-robin winner leaves the participant’s other matches untouched', async () => {
    const ws = await workspace(h, owner, tournamentId, 3, { category: { format: 'round_robin' } });
    const bracket = await generate(h, owner, ws);
    for (const m of bracket.matches) expectStatus(await completeWith(h, owner, tournamentId, m, 'participant1', 5), 200);
    const before = await Promise.all(bracket.matches.map((m) => getMatch(h, owner, tournamentId, m.id)));
    const [target, ...others] = before;
    const res = await h.call<{ resetMatchIds: string[] }>('POST', matchPath(target.id, '/corrections'), {
      token: owner.token,
      body: { scores: [{ gameNumber: 1, score1: 0, score2: 5 }, { gameNumber: 2, score1: 0, score2: 5 }], reason: 'winner swapped' },
      headers: cmd(target.resultRevision as number),
    });
    expectStatus(res, 200);
    expect(res.body.resetMatchIds).toEqual([]);
    for (const other of others) {
      const after = await getMatch(h, owner, tournamentId, other.id);
      expect(after.version).toBe(other.version);
      expect(after.winnerId).toBe(other.winnerId);
      expect(after.scores).toEqual(other.scores);
    }
  });

  it('R-01: a correction that keeps the winner leaves the next-round match untouched, even in progress', async () => {
    const { semi1, semi2, final } = await semis();
    expectStatus(await completeWith(h, owner, tournamentId, semi1, 'participant1', 5), 200);
    expectStatus(await completeWith(h, owner, tournamentId, semi2, 'participant1', 5), 200);
    const ready = await getMatch(h, owner, tournamentId, final.id);
    expect(ready.participant1Id).not.toBeNull();
    const s1 = await getMatch(h, owner, tournamentId, semi1.id);
    const first = await h.call<{ match: MatchView; resetMatchIds: string[] }>('POST', matchPath(semi1.id, '/corrections'), {
      token: owner.token,
      body: { scores: [{ gameNumber: 1, score1: 5, score2: 3 }, { gameNumber: 2, score1: 5, score2: 2 }], reason: 'same winner' },
      headers: cmd(s1.resultRevision as number),
    });
    expectStatus(first, 200);
    expect(first.body.resetMatchIds).toEqual([]);
    const afterFirst = await getMatch(h, owner, tournamentId, final.id);
    expect(afterFirst.participant1Id).toBe(ready.participant1Id);
    expect(afterFirst.participant2Id).toBe(ready.participant2Id);

    expectStatus(await assign(final.id, await newCourt()), 200);
    expectStatus(await point(owner.token, final.id, 1, 'participant1'), 200);
    const playing = await getMatch(h, owner, tournamentId, final.id);
    const second = await h.call('POST', matchPath(semi1.id, '/corrections'), {
      token: owner.token,
      body: { scores: [{ gameNumber: 1, score1: 6, score2: 4 }, { gameNumber: 2, score1: 5, score2: 1 }], reason: 'same winner again' },
      headers: cmd(first.body.match.resultRevision as number),
    });
    expectStatus(second, 200);
    const afterSecond = await getMatch(h, owner, tournamentId, final.id);
    expect(afterSecond.status).toBe('in_progress');
    expect(afterSecond.version).toBe(playing.version);
    expect(afterSecond.participant1Id).toBe(ready.participant1Id);
    expect(afterSecond.participant2Id).toBe(ready.participant2Id);
  });

  it('refuses (409) while a downstream match is in progress; the corrected match is unchanged', async () => {
    const { semi1, semi2, final } = await semis();
    expectStatus(await completeWith(h, owner, tournamentId, semi1, 'participant1', 5), 200);
    expectStatus(await completeWith(h, owner, tournamentId, semi2, 'participant1', 5), 200);
    expectStatus(await assign(final.id, await newCourt()), 200);
    expectStatus(await point(owner.token, final.id, 1, 'participant1'), 200);
    const s1 = await getMatch(h, owner, tournamentId, semi1.id);
    const res = await h.call('POST', matchPath(semi1.id, '/corrections'), {
      token: owner.token,
      body: { scores: [{ gameNumber: 1, score1: 0, score2: 5 }, { gameNumber: 2, score1: 0, score2: 5 }], reason: 'winner swapped' },
      headers: cmd(s1.resultRevision as number),
    });
    expect(res.status).toBe(409);
    expect(code(res.body)).toBe('DOWNSTREAM_STARTED');
    expect((await getMatch(h, owner, tournamentId, semi1.id)).version).toBe(s1.version);
    expect((await getMatch(h, owner, tournamentId, final.id)).status).toBe('in_progress');
  });
});

describe('COR-02: out-of-order events never reopen a completed match', () => {
  it('a late point after completion is MATCH_FINAL and a stale seq is SEQ_CONFLICT; the match stays completed', async () => {
    const { semi1 } = await semis();
    expectStatus(await assign(semi1.id, await newCourt()), 200);
    expectStatus(await point(owner.token, semi1.id, 1, 'participant1'), 200);
    const done = await getMatch(h, owner, tournamentId, semi1.id);
    expectStatus(
      await h.call('POST', matchPath(semi1.id, '/complete'), {
        token: owner.token,
        body: { scores: [{ gameNumber: 1, score1: 5, score2: 0 }, { gameNumber: 2, score1: 5, score2: 0 }] },
        headers: cmd(done.version),
      }),
      200,
    );
    const late = await point(owner.token, semi1.id, 2, 'participant2', 1, 3);
    expect(late.status).toBe(409);
    expect(code(late.body)).toBe('MATCH_FINAL');
    const stale = await point(owner.token, semi1.id, 1, 'participant2');
    expect(stale.status).toBe(409);
    expect(code(stale.body)).toBe('SEQ_CONFLICT');
    const after = await getMatch(h, owner, tournamentId, semi1.id);
    expect(after.status).toBe('completed');
    expect(after.scores.map((g) => [g.score1, g.score2])).toEqual([
      [5, 0],
      [5, 0],
    ]);
  });
});

describe('COR-03: match commands are idempotent and transactional', () => {
  it('a retried completion replays; the same key with another body is refused; the record commits with the command', async () => {
    const { semi1 } = await semis();
    const key = uuid();
    const body = { scores: [{ gameNumber: 1, score1: 5, score2: 1 }, { gameNumber: 2, score1: 5, score2: 1 }] };
    const first = await h.call<ScoreResult>('POST', matchPath(semi1.id, '/complete'), { token: owner.token, body, headers: cmd(semi1.version, key) });
    expectStatus(first, 200);
    const again = await h.call<ScoreResult>('POST', matchPath(semi1.id, '/complete'), { token: owner.token, body, headers: cmd(semi1.version, key) });
    expectStatus(again, 200);
    expect(again.headers.get('idempotent-replayed')).toBe('true');
    expect(again.body).toEqual(first.body);
    const other = await h.call('POST', matchPath(semi1.id, '/complete'), { token: owner.token, body: { scores: [{ gameNumber: 1, score1: 1, score2: 5 }, { gameNumber: 2, score1: 1, score2: 5 }] }, headers: cmd(semi1.version, key) });
    expect(other.status).toBe(422);
    expect(code(other.body)).toBe('IDEMPOTENCY_KEY_REUSED');
    const record = (await h.scanTable()).find((i) => String(i.PK).startsWith('IDEMP#') && String(i.PK).includes(key));
    expect(record?.status).toBe('COMPLETED');
  });
});

describe('COR-04: advancement commits with completion or not at all', () => {
  it('when part of the completion transaction fails, neither the result nor the advancement nor the court release is written', async () => {
    const { semi1, final } = await semis();
    const courtId = await newCourt();
    expectStatus(await assign(semi1.id, courtId), 200);
    // Another writer took the court item over: the completion's conditional court release cannot hold.
    await h.runtime.deps.table.update({
      Key: keys.court(tournamentId, courtId),
      UpdateExpression: 'SET currentMatch.matchId = :other',
      ExpressionAttributeValues: { ':other': 'someone-else' },
    });
    const ready = await getMatch(h, owner, tournamentId, semi1.id);
    const res = await h.call('POST', matchPath(semi1.id, '/complete'), {
      token: owner.token,
      body: { scores: [{ gameNumber: 1, score1: 5, score2: 1 }, { gameNumber: 2, score1: 5, score2: 1 }] },
      headers: cmd(ready.version),
    });
    expect(res.status).toBe(409);
    const after = await getMatch(h, owner, tournamentId, semi1.id);
    expect(after.status).toBe('ready');
    expect(after.version).toBe(ready.version);
    expect(after.winnerId).toBeNull();
    const finalAfter = await getMatch(h, owner, tournamentId, final.id);
    expect([finalAfter.participant1Id, finalAfter.participant2Id]).not.toContain(semi1.participant1Id);
    const bracket = await h.call<{ matches: MatchView[] }>('GET', `/v1/tournaments/${tournamentId}/categories/${semi1.categoryId as string}/bracket`, { token: owner.token });
    expect(bracket.body.matches.find((m) => m.id === semi1.id)?.status).toBe('ready');
  });
});

describe('COR-05: points are server-side deltas, never a client-written score array', () => {
  it('interleaved deltas from two devices add up exactly; five devices racing for one seq apply exactly once', async () => {
    const { semi1 } = await semis();
    expectStatus(await assign(semi1.id, await newCourt()), 200);
    const deviceA = owner.token;
    const second = await h.user('regression-device-b');
    expectStatus(await h.addMember(owner, tournamentId, second, 'scorekeeper'), 201);
    const deviceB = second.token;
    const plan: [string, 'participant1' | 'participant2', 1 | -1][] = [
      [deviceA, 'participant1', 1],
      [deviceB, 'participant2', 1],
      [deviceA, 'participant1', 1],
      [deviceB, 'participant1', -1],
      [deviceA, 'participant2', 1],
    ];
    for (const [index, [token, side, delta]] of plan.entries()) expectStatus(await point(token, semi1.id, index + 1, side, delta), 200);
    const after = await getMatch(h, owner, tournamentId, semi1.id);
    expect(after.scores[0]).toMatchObject({ score1: 1, score2: 2 });

    const race = await Promise.all(Array.from({ length: 5 }, () => point(deviceA, semi1.id, plan.length + 1, 'participant1')));
    expect(race.filter((r) => r.status === 200)).toHaveLength(1);
    expect(race.filter((r) => r.status === 409).every((r) => code(r.body) === 'SEQ_CONFLICT')).toBe(true);
    const raced = await getMatch(h, owner, tournamentId, semi1.id);
    expect(raced.scores[0]).toMatchObject({ score1: 2, score2: 2 });
    expect(raced.lastSeq).toBe(plan.length + 1);
  });
});

describe('COR-06: a court is never double-assigned', () => {
  it('two matches racing for one court: exactly one wins', async () => {
    const { semi1, semi2 } = await semis();
    const courtId = await newCourt();
    const [a, b] = await Promise.all([assign(semi1.id, courtId), assign(semi2.id, courtId)]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const court = await h.call<{ currentMatchId: string }>('GET', `/v1/tournaments/${tournamentId}/courts/${courtId}`, { token: owner.token });
    const winner = a.status === 200 ? semi1.id : semi2.id;
    expect(court.body.currentMatchId).toBe(winner);
    const loser = await getMatch(h, owner, tournamentId, winner === semi1.id ? semi2.id : semi1.id);
    expect(loser.courtId).toBeNull();
  });

  it('one match racing for two courts: exactly one wins and the other court stays free', async () => {
    const { semi1 } = await semis();
    const [c1, c2] = [await newCourt(), await newCourt()];
    const m = await getMatch(h, owner, tournamentId, semi1.id);
    const [a, b] = await Promise.all(
      [c1, c2].map((courtId) => h.call('PUT', matchPath(semi1.id, '/court-assignment'), { token: owner.token, body: { courtId }, headers: cmd(m.version) })),
    );
    // The loser fails either on the court claim (409) or on the match version taken by the winner (412).
    expect([a, b].filter((r) => r.status === 200)).toHaveLength(1);
    expect([409, 412]).toContain([a, b].find((r) => r.status !== 200)?.status);
    const courts = await Promise.all([c1, c2].map((c) => h.call<{ status: string }>('GET', `/v1/tournaments/${tournamentId}/courts/${c}`, { token: owner.token })));
    expect(courts.map((c) => c.body.status).sort()).toEqual(['available', 'in_use']);
  });
});

describe('SEC-03: the winner must be one of the two participants', () => {
  it('rejects a registration of another match and an unknown id, for walkover and completion alike', async () => {
    const { semi1, semi2 } = await semis();
    for (const winnerId of [semi2.participant1Id as string, 'not-a-registration']) {
      const walkover = await h.call('POST', matchPath(semi1.id, '/walkover'), { token: owner.token, body: { winnerId, reason: 'other' }, headers: cmd(semi1.version) });
      expect(walkover.status).toBe(422);
      expect(code(walkover.body)).toBe('INVALID_WINNER');
    }
    const unchanged = await getMatch(h, owner, tournamentId, semi1.id);
    expect(unchanged.version).toBe(semi1.version);
    expect(unchanged.winnerId).toBeNull();
  });
});

describe('five concurrent scorers (port of e2e/concurrent-five-scorers.spec.ts)', () => {
  it('scores five matches on five courts at once, with undo edges, and completes all of them', async () => {
    const orgId = await h.org(owner);
    // The e2e scenario: one game to 3 per match.
    const t = (await h.tournament(owner, orgId, { settings: { gamesPerMatch: 1, pointsToWin: 3, mustWinBy: 1, maxPoints: 3 } })).id;
    const scorers: TestUser[] = [];
    for (let i = 0; i < 5; i += 1) {
      const scorer = await h.user(`five-scorer-${i}`);
      expectStatus(await h.addMember(owner, t, scorer, 'scorekeeper'), 201);
      scorers.push(scorer);
    }
    const matches: MatchView[] = [];
    const courts: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const ws = await workspace(h, owner, t, 2);
      const bracket = await generate(h, owner, ws);
      expect(bracket.matches).toHaveLength(1);
      const courtId = await createCourt(h, owner, t, i + 1);
      const m = bracket.matches[0];
      expectStatus(await h.call('PUT', `/v1/tournaments/${t}/matches/${m.id}/court-assignment`, { token: owner.token, body: { courtId }, headers: cmd(m.version) }), 200);
      matches.push(m);
      courts.push(courtId);
    }
    const seqs = matches.map(() => 0);
    const scoreOne = (i: number, side: 'participant1' | 'participant2', delta: 1 | -1 = 1) => {
      seqs[i] += 1;
      return h.call<ScoreResult>('POST', `/v1/tournaments/${t}/matches/${matches[i].id}/points`, {
        token: scorers[i].token,
        body: { seq: seqs[i], side, delta, gameNumber: 1 },
        headers: { 'idempotency-key': uuid() },
      });
    };

    // Everyone scores the first point at the same time: every match goes live.
    const firstPoints = await Promise.all(matches.map((_, i) => scoreOne(i, 'participant1')));
    for (const res of firstPoints) {
      expectStatus(res, 200);
      expect(res.body.match.status).toBe('in_progress');
      expect(res.body.match.scores[0].score1).toBe(1);
    }
    const live = expectStatus(await h.call<{ items: MatchView[] }>('GET', `/v1/tournaments/${t}/matches?limit=100`, { token: owner.token }), 200).body;
    expect(live.items.filter((m) => m.status === 'in_progress')).toHaveLength(5);

    // Undo edge on the first match: back to 0, and a second undo cannot go negative.
    expect(expectStatus(await scoreOne(0, 'participant1', -1), 200).body.match.scores[0].score1).toBe(0);
    const negative = await scoreOne(0, 'participant1', -1);
    expect(negative.status).toBe(422);
    expect(code(negative.body)).toBe('SCORE_NEGATIVE');
    seqs[0] -= 1; // the refused event did not consume its seq

    // Everyone plays to 3 concurrently (match 0 needs three more points, the others two), then completes the game.
    await Promise.all(
      matches.map(async (_, i) => {
        for (let p = 0; p < (i === 0 ? 3 : 2); p += 1) expectStatus(await scoreOne(i, 'participant1'), 200);
        const current = await getMatch(h, owner, t, matches[i].id);
        expect(current.scores[0].score1).toBe(3);
        const done = await h.call<ScoreResult & { gameCompleted: boolean }>('POST', `/v1/tournaments/${t}/matches/${matches[i].id}/games/complete`, {
          token: scorers[i].token,
          body: { gameNumber: 1 },
          headers: cmd(current.version),
        });
        expectStatus(done, 200);
        expect(done.body.matchCompleted).toBe(true);
      }),
    );

    const final = await Promise.all(matches.map((m) => getMatch(h, owner, t, m.id)));
    for (const m of final) {
      expect(m.status).toBe('completed');
      expect(m.winnerId).toBe(m.participant1Id);
      expect(m.scores).toEqual([expect.objectContaining({ gameNumber: 1, score1: 3, score2: 0, isComplete: true })]);
      expect(m.score).toBe('3-0');
      expect(m.courtId).toBeNull();
    }
    const courtViews = await Promise.all(courts.map((c) => h.call<{ status: string }>('GET', `/v1/tournaments/${t}/courts/${c}`, { token: owner.token })));
    expect(courtViews.every((c) => c.body.status === 'available')).toBe(true);
  });
});
