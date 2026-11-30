// @vitest-environment node
// B-03: a bulk bracket flush that dies part way must not leave its scope `generating` forever. The flush writes an undo
// journal (the original of every key it puts or deletes) before its first destructive batch; once the lease has
// expired, the next write command restores the journaled originals and returns the scope to its pre-flush version.
// Each test kills the flush (or the recovery) at a batch boundary with the fault injector in support/faults.ts.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { bracketKeys, scopeOf } from '../src/data/bracket/scope';
import { keys } from '../src/data/keys';
import type { Item, Table } from '../src/data/table';
import { TransactionConflictError } from '../src/data/transaction';
import { BracketSession } from '../src/matches/bracket-session';
import { startHarness, uuid, type ApiResult, type Harness, type TestUser } from './support/harness';
import { afterFlushBatches, afterRestoreWrites, countFlushBatches, FaultInjector, isJournalBatch, type FaultSession } from './support/faults';
import { cmd, completeWith, createPlayer, expectStatus, playable, register, type BracketView, type Workspace } from './support/workspace';

let h: Harness;
let owner: TestUser;
let orgId: string;
let table: Table;
let faults: FaultInjector;

/** The bulk lease (bracket-session.ts LEASE_SECONDS) plus one second. */
const PAST_LEASE = 121;

beforeAll(async () => {
  h = await startHarness();
  owner = await h.user('journal-owner');
  orgId = await h.org(owner);
  table = h.runtime.deps.table;
  faults = new FaultInjector(table);
});

afterEach(() => {
  faults.endTest();
});

afterAll(async () => {
  faults.restore();
  await h.close();
});

const now = (): string => h.clock.now().toISOString();

/** A fresh tournament (its own bracket partition) with `count` seeded, approved singles registrations. */
const fixture = async (count: number, category: Record<string, unknown> = {}): Promise<Workspace> => {
  const tournamentId = (await h.tournament(owner, orgId, { settings: { gamesPerMatch: 3, pointsToWin: 21, mustWinBy: 2, maxPoints: 30 } })).id;
  const res = await h.call<{ id: string }>('POST', `/v1/tournaments/${tournamentId}/categories`, {
    token: owner.token,
    body: { name: `Cat ${uuid().slice(0, 6)}`, type: 'singles', gender: 'open', ageGroup: 'open', format: 'single_elimination', seedingEnabled: true, ...category },
  });
  const categoryId = expectStatus(res, 201).body.id;
  const registrationIds: string[] = [];
  for (let i = 1; i <= count; i += 1) {
    // Pool standings break ties by registeredAt, then id (standings.ts); ids are ULIDs (clock ms, then random bits).
    // Two registrations in the same millisecond therefore order at random, and the elimination draw with them.
    // Stepping the clock keeps that order equal to roster order, so the reference and every killed run match.
    h.clock.advance(0.002);
    const playerId = await createPlayer(h, owner, tournamentId, `P${i}`);
    h.clock.advance(0.002);
    registrationIds.push(await register(h, owner, tournamentId, categoryId, playerId, i));
  }
  return { tournamentId, categoryId, registrationIds };
};

const bracketPath = (ws: Workspace, suffix = ''): string => `/v1/tournaments/${ws.tournamentId}/categories/${ws.categoryId}/bracket${suffix}`;
const eliminationPath = (ws: Workspace): string => `/v1/tournaments/${ws.tournamentId}/categories/${ws.categoryId}/elimination`;

const generateCall = (ws: Workspace, body: Record<string, unknown> = {}) =>
  h.call<BracketView>('POST', bracketPath(ws), { token: owner.token, body: { rngSeed: 'fixed', ...body }, headers: cmd() });
const regenerateCall = (ws: Workspace) =>
  h.call<BracketView>('POST', bracketPath(ws, '/pools/regenerate'), { token: owner.token, body: { poolGroupCount: 8, rngSeed: 'again' }, headers: cmd() });
const eliminationCall = (ws: Workspace) =>
  h.call<BracketView>('POST', eliminationPath(ws), { token: owner.token, body: { qualifierCutMode: 'top_n_per_pool', qualifiersPerPool: 4 }, headers: cmd() });
const readBracket = async (ws: Workspace): Promise<BracketView> => expectStatus(await h.call<BracketView>('GET', bracketPath(ws), { token: owner.token }), 200).body;

const playOut = async (ws: Workspace): Promise<void> => {
  for (let guard = 0; guard < 20; guard += 1) {
    const open = playable(await readBracket(ws));
    if (open.length === 0) return;
    for (const m of open) expectStatus(await completeWith(h, owner, ws.tournamentId, m), 200);
  }
  throw new Error('playOut did not finish');
};

/** Every item of the tournament's bracket partition except journal chunks, without TTL fields, in key order. */
const partition = async (tournamentId: string): Promise<Item[]> => {
  const items = await table.queryAll({ KeyConditionExpression: 'PK = :pk', ExpressionAttributeValues: { ':pk': keys.bracketPartition(tournamentId) }, ConsistentRead: true });
  return items
    .filter((item) => item.type !== 'BracketJournal')
    .map(({ expiresAt: _ttl, ...rest }) => rest)
    .sort((a, b) => String(a.SK).localeCompare(String(b.SK)));
};

const journalChunks = async (tournamentId: string): Promise<Item[]> =>
  (await table.queryAll({ KeyConditionExpression: 'PK = :pk', ExpressionAttributeValues: { ':pk': keys.bracketPartition(tournamentId) }, ConsistentRead: true })).filter(
    (item) => item.type === 'BracketJournal',
  );

const meta = async (ws: Workspace): Promise<Item | undefined> => table.get(bracketKeys.meta(ws.tournamentId, scopeOf(ws.categoryId)), { consistent: true });

/** The bracket without its random ids: registrations by roster position, matches in stage/group/round/number order. */
const normalized = (bracket: BracketView, ws: Workspace): string[] => {
  const who = (id: string | null): string => (id === null ? '-' : String(ws.registrationIds.indexOf(id)));
  return bracket.matches
    .map((m) => [m.stageId, m.groupId ?? '-', String(m.round).padStart(2, '0'), String(m.matchNumber).padStart(3, '0'), who(m.participant1Id), who(m.participant2Id), m.status].join('|'))
    .sort();
};

const expectBusy = (res: { status: number; body: unknown }): void => {
  expect(res.status, JSON.stringify(res.body)).toBe(409);
  expect((res.body as { code?: string }).code).toBe('BRACKET_BUSY');
};

interface BulkCase {
  readonly name: string;
  /** Builds the scope the operation starts from. */
  readonly arrange: () => Promise<Workspace>;
  /** The operation that goes through the bulk flush; resolves to its HTTP result. */
  readonly act: (ws: Workspace) => Promise<ApiResult<BracketView>>;
  readonly ok: number;
  /** Flush batches of an uninterrupted run (asserted against the reference run, so a drift fails loudly). */
  readonly batches: number;
}

const cases: BulkCase[] = [
  { name: 'generating a 32-player bracket', arrange: () => fixture(32), act: (ws) => generateCall(ws), ok: 201, batches: 6 },
  {
    name: 'generating elimination from completed pools (32 qualifiers)',
    arrange: async () => {
      const ws = await fixture(32, { format: 'pool_to_elimination' });
      expectStatus(await generateCall(ws, { poolGroupCount: 8 }), 201);
      await playOut(ws);
      return ws;
    },
    act: (ws) => eliminationCall(ws),
    ok: 201,
    batches: 4,
  },
  {
    name: 'regenerating 32-player pools (deletes and fences existing items)',
    arrange: async () => {
      const ws = await fixture(32, { format: 'pool_to_elimination' });
      expectStatus(await generateCall(ws, { poolGroupCount: 8 }), 201);
      return ws;
    },
    act: (ws) => regenerateCall(ws),
    ok: 200,
    batches: 17,
  },
];

/** The uninterrupted run: its normalized result and how many flush batches it sends. */
const reference = async (c: BulkCase, f: FaultSession): Promise<{ result: string[]; batches: number }> => {
  const ws = await c.arrange();
  const counter = countFlushBatches(f);
  const res = await c.act(ws);
  f.revive();
  expectStatus(res, c.ok);
  expect(await journalChunks(ws.tournamentId)).toEqual([]);
  return { result: normalized(await readBracket(ws), ws), batches: counter.count() };
};

/** Arranges the case and kills its bulk flush with `rule`; returns the workspace and the pre-flush partition. */
const killed = async (c: BulkCase, f: FaultSession, rule: Parameters<FaultSession['killWhen']>[0]): Promise<{ ws: Workspace; before: Item[] }> => {
  const ws = await c.arrange();
  const before = await partition(ws.tournamentId);
  f.killWhen(rule);
  const res = await c.act(ws);
  expect(f.killed).toBe(true);
  f.revive();
  expect(res.status).toBeGreaterThanOrEqual(500);
  expect((await meta(ws))?.state).toBe('generating');
  return { ws, before };
};

// The tests build 32-player tournaments over HTTP (and play out pool stages); on DynamoDB Local one boundary of the
// slowest case takes a few seconds, so each boundary is its own test with room to spare under a loaded CI run.
// On a loaded runner one boundary against DynamoDB Local has taken 33 s and then passed 60 s twice in a row (run
// 46315248969), so that job gets a wider budget; the in-process table keeps the tight one.
vi.setConfig({ testTimeout: process.env.DDB_ENDPOINT ? 180_000 : 60_000 });

/**
 * Every boundary on the in-process table. On DynamoDB Local (DDB_ENDPOINT, the CI integration job) a representative
 * subset: no batch written, the first batch, the middle, the last batch, and all batches written (finalize killed).
 */
const boundariesOf = (c: BulkCase): number[] => {
  const all = Array.from({ length: c.batches + 1 }, (_, i) => i);
  if (!process.env.DDB_ENDPOINT) return all;
  return [...new Set([0, 1, Math.floor(c.batches / 2), c.batches - 1, c.batches])];
};

describe.each(cases)('a bulk flush killed at every batch boundary: $name', (c) => {
  let ref: { result: string[]; batches: number };

  beforeAll(async () => {
    ref = await reference(c, faults.session());
  });

  it('sends the number of flush batches the boundaries below are built from', () => {
    expect(ref.batches).toBe(c.batches);
  });

  it.each(boundariesOf(c))('killed after %i batch(es): BRACKET_BUSY while the lease lives, then the next command restores the pre-flush scope and the operation reruns', async (boundary) => {
    const f = faults.session();
    const label = `${c.name}, killed after ${boundary}/${c.batches} batches`;
    const { ws, before } = await killed(c, f, afterFlushBatches(boundary));
    expect((await journalChunks(ws.tournamentId)).length, label).toBeGreaterThan(0);

    // A live lease still answers 409 BRACKET_BUSY, exactly as before.
    expectBusy(await c.act(ws));

    h.clock.advance(PAST_LEASE);
    const session = await BracketSession.loadForWrite(table, ws.tournamentId, scopeOf(ws.categoryId), now());
    session.assertReady(now());
    expect(await partition(ws.tournamentId), label).toEqual(before);
    expect(session.version, label).toBe((before.find((i) => i.type === 'BracketScope')?.ver as number | undefined) ?? 0);
    expect(await journalChunks(ws.tournamentId), label).toEqual([]);

    const rerun = await c.act(ws);
    expect(rerun.status, `${label}: ${JSON.stringify(rerun.body)}`).toBe(c.ok);
    expect(normalized(await readBracket(ws), ws), label).toEqual(ref.result);
  });
});

describe('undo journal recovery', () => {
  it('recovers on the next HTTP command by itself (no direct call)', async () => {
    const f = faults.session();
    const c = cases[1];
    const ref = await reference(c, f);
    const { ws } = await killed(c, f, afterFlushBatches(2));
    h.clock.advance(PAST_LEASE);
    expectStatus(await c.act(ws), 201);
    expect(normalized(await readBracket(ws), ws)).toEqual(ref.result);
    expect(await journalChunks(ws.tournamentId)).toEqual([]);
  });

  it('releases a flush that died before its journal was armed (fences removed, nothing restored)', async () => {
    const f = faults.session();
    const c = cases[2];
    const { ws, before } = await killed(c, f, isJournalBatch);
    const fenced = (await partition(ws.tournamentId)).filter((item) => item.bulkLease !== undefined);
    expect(fenced.length).toBeGreaterThan(0);
    h.clock.advance(PAST_LEASE);
    await BracketSession.loadForWrite(table, ws.tournamentId, scopeOf(ws.categoryId), now());
    expect(await partition(ws.tournamentId)).toEqual(before);
    expectStatus(await c.act(ws), 200);
  });

  it('converges when the recovery itself dies part way, again and again', async () => {
    const f = faults.session();
    const c = cases[2];
    const { ws, before } = await killed(c, f, afterFlushBatches(5));
    for (const writes of [0, 3, 20, 60]) {
      h.clock.advance(PAST_LEASE);
      f.killWhen(afterRestoreWrites(writes));
      await expect(BracketSession.loadForWrite(table, ws.tournamentId, scopeOf(ws.categoryId), now())).rejects.toThrow(/injected fault/);
      f.revive();
      // The dead recoverer's claim is a live lease too.
      expectBusy(await c.act(ws));
    }
    h.clock.advance(PAST_LEASE);
    await BracketSession.loadForWrite(table, ws.tournamentId, scopeOf(ws.categoryId), now());
    expect(await partition(ws.tournamentId)).toEqual(before);
    expect(await journalChunks(ws.tournamentId)).toEqual([]);
    expectStatus(await c.act(ws), 200);
  });

  it('splits a large journal into several chunks under the item limit and restores from all of them', async () => {
    const f = faults.session();
    // 128 players in 32 pools: 192 pool matches, so deleting the bracket journals ~800 KB of originals.
    const ws = await fixture(128, { format: 'pool_to_elimination' });
    expectStatus(await generateCall(ws, { poolGroupCount: 32 }), 201);
    const before = await partition(ws.tournamentId);
    f.killWhen(afterFlushBatches(7));
    expect((await h.call('DELETE', bracketPath(ws), { token: owner.token, headers: cmd() })).status).toBeGreaterThanOrEqual(500);
    f.revive();
    const chunks = await journalChunks(ws.tournamentId);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(Buffer.byteLength(chunk.entries as string)).toBeLessThan(390 * 1024);
    h.clock.advance(PAST_LEASE);
    await BracketSession.loadForWrite(table, ws.tournamentId, scopeOf(ws.categoryId), now());
    expect(await partition(ws.tournamentId)).toEqual(before);
    expect(await journalChunks(ws.tournamentId)).toEqual([]);
    expect((await h.call('DELETE', bracketPath(ws), { token: owner.token, headers: cmd() })).status).toBe(204);
  });

  it('lets exactly one of two concurrent recoverers win', async () => {
    const f = faults.session();
    const c = cases[2];
    const { ws, before } = await killed(c, f, afterFlushBatches(3));
    h.clock.advance(PAST_LEASE);
    const scope = scopeOf(ws.categoryId);
    const [a, b] = await Promise.all([BracketSession.load(table, ws.tournamentId, scope), BracketSession.load(table, ws.tournamentId, scope)]);
    const outcomes = await Promise.allSettled([a.recoverExpiredJournal(now()), b.recoverExpiredJournal(now())]);
    expect(outcomes.filter((o) => o.status === 'fulfilled').map((o) => (o as PromiseFulfilledResult<string>).value)).toEqual(['recovered']);
    const lost = outcomes.find((o) => o.status === 'rejected') as PromiseRejectedResult;
    expect(lost.reason).toBeInstanceOf(TransactionConflictError);
    expect(await partition(ws.tournamentId)).toEqual(before);
    expectStatus(await c.act(ws), 200);
  });

  it('keeps BRACKET_BUSY when a journaled match moved after the crash (no guessed recovery); DELETE still works', async () => {
    const f = faults.session();
    const c = cases[2];
    const { ws } = await killed(c, f, afterFlushBatches(5));
    h.clock.advance(PAST_LEASE);
    // A direct writer (the fence expired with the lease) moved a MatchState the dead flush had journaled.
    const { bulkLease: _fence, ...ms } = (await partition(ws.tournamentId)).find((item) => item.type === 'MatchState') as Item;
    await table.put({ Item: { ...ms, ver: (ms.ver as number) + 7, plannedCourtId: 'moved' } });
    const session = await BracketSession.loadForWrite(table, ws.tournamentId, scopeOf(ws.categoryId), now());
    expect(() => session.assertReady(now())).toThrow(/being generated/);
    // Commands that never took over an expired lease stay busy; generation and deletion take it over as before.
    expectBusy(await eliminationCall(ws));
    const res = await h.call('DELETE', bracketPath(ws), { token: owner.token, headers: cmd() });
    expect(res.status, JSON.stringify(res.body)).toBe(204);
  });

  it('keeps today’s behaviour for an expired lease without a journal (BRACKET_BUSY; DELETE bracket works)', async () => {
    // 32 players: deleting the bracket goes through the bulk path, the only one that takes over an expired lease.
    const ws = await fixture(32);
    const bracket = expectStatus(await generateCall(ws), 201).body;
    await table.update({
      Key: { ...bracketKeys.meta(ws.tournamentId, scopeOf(ws.categoryId)) },
      UpdateExpression: 'SET #lock = :lock, #state = :g',
      ExpressionAttributeNames: { '#lock': 'lock', '#state': 'state' },
      ExpressionAttributeValues: { ':lock': { opId: 'legacy', leaseUntil: '2020-01-01T00:00:00.000Z' }, ':g': 'generating' },
    });
    const before = await partition(ws.tournamentId);
    expect(await BracketSession.loadForWrite(table, ws.tournamentId, scopeOf(ws.categoryId), now()).then((s) => s.meta?.state)).toBe('generating');
    expect(await partition(ws.tournamentId)).toEqual(before);
    expectBusy(await completeWith(h, owner, ws.tournamentId, playable(bracket)[0]));
    const res = await h.call('DELETE', bracketPath(ws), { token: owner.token, headers: cmd() });
    expect(res.status, JSON.stringify(res.body)).toBe(204);
  });
});

describe('a correction-shaped bulk flush (existing MatchStates and records rewritten) killed at every boundary', () => {
  const rewrite = async (ws: Workspace, opId: string): Promise<void> => {
    const session = await BracketSession.loadForWrite(table, ws.tournamentId, scopeOf(ws.categoryId), now());
    session.assertReady(now());
    for (const ms of session.matchStates()) session.setMatchState({ ...ms, plannedCourtId: 'bulk', updatedAt: now() });
    for (const record of session.store.records('match')) session.store.update('match', record.id, { ...record, child_count: 0, number: Number(record.number) });
    for (const record of session.store.records('round')) session.store.update('round', record.id, { ...record, label: 'rewritten' });
    await session.commit({ now: now(), opId, bulk: true });
  };

  it('restores the pre-flush scope, then the next command and the rerun succeed', async () => {
    const f = faults.session();
    const counterWs = await fixture(32);
    expectStatus(await generateCall(counterWs), 201);
    const counter = countFlushBatches(f);
    await rewrite(counterWs, uuid());
    f.revive();
    const batches = counter.count();
    expect(batches).toBeGreaterThan(1);

    for (let boundary = 0; boundary <= batches; boundary += 1) {
      const label = `killed after ${boundary}/${batches} batches`;
      const ws = await fixture(32);
      const bracket = expectStatus(await generateCall(ws), 201).body;
      const before = await partition(ws.tournamentId);
      f.killWhen(afterFlushBatches(boundary));
      await expect(rewrite(ws, uuid()), label).rejects.toThrow(/injected fault/);
      f.revive();
      await expect(rewrite(ws, uuid()), label).rejects.toMatchObject({ code: 'BRACKET_BUSY' });

      h.clock.advance(PAST_LEASE);
      await rewrite(ws, uuid());
      const after = await BracketSession.load(table, ws.tournamentId, scopeOf(ws.categoryId));
      expect(after.version, label).toBe((before.find((i) => i.type === 'BracketScope')?.ver as number) + 1);
      expect(after.matchStates().every((ms) => ms.plannedCourtId === 'bulk'), label).toBe(true);
      expect(after.store.records('round').every((r) => r.label === 'rewritten'), label).toBe(true);
      expect(await journalChunks(ws.tournamentId), label).toEqual([]);
      expectStatus(await completeWith(h, owner, ws.tournamentId, playable(bracket)[0]), 200);
    }
  });

  it('restores exactly the pre-flush items (deep-equal) before the rerun', async () => {
    const f = faults.session();
    const ws = await fixture(32);
    expectStatus(await generateCall(ws), 201);
    const before = await partition(ws.tournamentId);
    f.killWhen(afterFlushBatches(2));
    await expect(rewrite(ws, uuid())).rejects.toThrow(/injected fault/);
    f.revive();
    h.clock.advance(PAST_LEASE);
    await BracketSession.loadForWrite(table, ws.tournamentId, scopeOf(ws.categoryId), now());
    expect(await partition(ws.tournamentId)).toEqual(before);
  });
});

describe('fault injector', () => {
  it('refuses a session of a finished test, so a timed-out test cannot arm kills inside the next one', () => {
    const stale = faults.session();
    faults.endTest();
    expect(() => stale.killWhen(() => true)).toThrow(/after its test finished/);
    expect(() => stale.revive()).toThrow(/after its test finished/);
    const current = faults.session();
    current.killWhen(() => false);
    expect(current.killed).toBe(false);
  });
});
