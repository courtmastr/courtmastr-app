// @vitest-environment node
// Bulk (leased) bracket flushes against the direct MatchState writers (scorePoint, start, court assignment,
// non-deciding game completion, score replacement, release, auto-assign, scheduling), DDB 4.2 bulk mode and 5.3:
//   - a direct write that lands between the bulk session's load and its flush must not be clobbered by the
//     unconditional BatchWriteItem (the flush aborts and the unit of work retries on fresh state);
//   - while the bulk lease is held, a direct writer of a MatchState the flush rewrites gets 409 BRACKET_BUSY.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bracketKeys } from '../src/data/bracket/scope';
import { keys } from '../src/data/keys';
import type { Item, Table } from '../src/data/table';
import { TransactionConflictError } from '../src/data/transaction';
import { BracketSession } from '../src/matches/bracket-session';
import { firstGame, fromMatchStateItem } from '../src/matches/match-state';
import { startHarness, uuid, type Harness, type TestUser } from './support/harness';
import { cmd, createCourt, expectStatus, generate, getMatch, workspace, type MatchView } from './support/workspace';

let h: Harness;
let owner: TestUser;
let tournamentId: string;
let table: Table;

beforeAll(async () => {
  h = await startHarness();
  owner = await h.user('fence-owner');
  const orgId = await h.org(owner);
  tournamentId = (await h.tournament(owner, orgId, { settings: { gamesPerMatch: 3, pointsToWin: 5, mustWinBy: 2, maxPoints: 7 } })).id;
  table = h.runtime.deps.table;
});

afterAll(async () => {
  await h.close();
});

const matchPath = (matchId: string, suffix = ''): string => `/v1/tournaments/${tournamentId}/matches/${matchId}${suffix}`;

const point = (matchId: string, seq: number) =>
  h.call<Record<string, unknown>>('POST', matchPath(matchId, '/points'), {
    token: owner.token,
    body: { seq, side: 'participant1', delta: 1, gameNumber: 1 },
    headers: { 'idempotency-key': uuid() },
  });

const scopeOfMatch = async (matchId: string): Promise<string> => ((await table.get(keys.matchRef(tournamentId, matchId), { consistent: true })) as Item).scope as string;

/** A 4-player bracket with semi1 started on a court (in progress) and semi2 queued. */
const fixture = async (): Promise<{ semi1: MatchView; semi2: MatchView; scope: string; court: string }> => {
  const ws = await workspace(h, owner, tournamentId, 4, { seeded: true });
  const bracket = await generate(h, owner, ws);
  const [semi1, semi2] = bracket.matches.filter((m) => m.round === 1);
  const court = await createCourt(h, owner, tournamentId, Math.floor(Math.random() * 1e6));
  const current = await getMatch(h, owner, tournamentId, semi1.id);
  expectStatus(await h.call('POST', matchPath(semi1.id, '/start'), { token: owner.token, body: { courtId: court }, headers: cmd(current.version) }), 200);
  return { semi1, semi2, scope: await scopeOfMatch(semi1.id), court };
};

/** A bulk unit of work that rewrites both semifinal MatchStates (as a large correction or a regeneration would). */
const bulkRewrite = async (scope: string, matchIds: readonly string[]): Promise<BracketSession> => {
  const session = await BracketSession.load(table, tournamentId, scope);
  for (const id of matchIds) {
    const ms = session.byApiMatchId(id);
    if (!ms) throw new Error(`no MatchState for ${id}`);
    session.setMatchState({ ...ms, scores: [firstGame()], updatedAt: new Date().toISOString(), plannedCourtId: 'bulk' });
  }
  return session;
};

const matchStateItem = async (scope: string, matchId: string): Promise<Item> => {
  const session = await BracketSession.load(table, tournamentId, scope);
  const ms = session.byApiMatchId(matchId);
  return (await table.get(bracketKeys.matchState(tournamentId, scope, ms?.bracketMatchId as string), { consistent: true })) as Item;
};

describe('bulk bracket flush vs direct MatchState writers', () => {
  it('does not clobber a point scored after the bulk session loaded (aborts, lease released)', async () => {
    const { semi1, semi2, scope } = await fixture();
    const session = await bulkRewrite(scope, [semi1.id, semi2.id]);
    // A scorer lands a point after the bulk session loaded the scope.
    expectStatus(await point(semi1.id, 1), 200);
    await expect(session.commit({ now: new Date().toISOString(), opId: uuid(), bulk: true })).rejects.toBeInstanceOf(TransactionConflictError);

    const after = fromMatchStateItem(await matchStateItem(scope, semi1.id));
    expect(after.scores[0].score1).toBe(1);
    expect(after.lastSeq).toBe(1);
    expect(after.plannedCourtId).toBeUndefined();
    const reloaded = await BracketSession.load(table, tournamentId, scope);
    expect(reloaded.meta?.state).toBe('ready');
    expect(reloaded.meta?.lock).toBeUndefined();
    // Nothing fenced is left behind: the scorer carries on.
    expectStatus(await point(semi1.id, 2), 200);
  });

  it('answers 409 BRACKET_BUSY to direct writers while the bulk lease is held, then lets them through', async () => {
    const { semi1, semi2, scope } = await fixture();
    const otherCourt = await createCourt(h, owner, tournamentId, Math.floor(Math.random() * 1e6));
    const session = await bulkRewrite(scope, [semi1.id, semi2.id]);
    const during: Record<string, { status: number; code?: string }> = {};
    const original = table.batchWrite.bind(table);
    table.batchWrite = async (requests) => {
      // Probe once, at the first batch write of the flush (the undo journal, after the fences). The journal cleanup
      // after the finalize is another batch write, when the lease is already gone.
      if (during.point) return original(requests);
      const scored = await point(semi1.id, 1);
      during.point = { status: scored.status, code: scored.body.code as string | undefined };
      const v = (await getMatch(h, owner, tournamentId, semi2.id)).version;
      const assigned = await h.call<Record<string, unknown>>('PUT', matchPath(semi2.id, '/court-assignment'), { token: owner.token, body: { courtId: otherCourt }, headers: cmd(v) });
      during.assign = { status: assigned.status, code: assigned.body.code as string | undefined };
      return original(requests);
    };
    try {
      await session.commit({ now: new Date().toISOString(), opId: uuid(), bulk: true });
    } finally {
      table.batchWrite = original;
    }
    expect(during.point).toEqual({ status: 409, code: 'BRACKET_BUSY' });
    expect(during.assign).toEqual({ status: 409, code: 'BRACKET_BUSY' });

    const after = fromMatchStateItem(await matchStateItem(scope, semi1.id));
    expect(after.plannedCourtId).toBe('bulk');
    expect((await matchStateItem(scope, semi1.id)).bulkLease).toBeUndefined();
    expectStatus(await point(semi1.id, 1), 200);
  });
});
