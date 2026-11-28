// @vitest-environment node
// Parity of brackets-manager on the DynamoDB unit-of-work storage with brackets-memory-db, through the table:
// every step loads the scope from DynamoDB (ddb-local-fake), runs one brackets-manager call and flushes it
// (transactional or bulk), exactly like a command handler. The reloaded records must equal the reference.
import { BracketsManager, type CrudInterface } from 'brackets-manager';
import { InMemoryDatabase } from 'brackets-memory-db';
import { createFakeDocumentClient } from '@courtmastr/ddb-local-fake';
import { describe, expect, it } from 'vitest';
import { BRACKET_TABLES, scopeOf } from '../src/data/bracket/scope';
import { canonicalRecord, type BracketRecord } from '../src/data/bracket/uow-storage';
import { ensureTable, Table } from '../src/data/table';
import { BracketSession } from '../src/matches/bracket-session';

type Step = (manager: BracketsManager, storage: CrudInterface) => Promise<void>;

const T = 'T1';
const NOW = '2026-11-26T12:00:00.000Z';

const normalize = (tables: Record<string, BracketRecord[]>): Record<string, BracketRecord[]> => {
  const out: Record<string, BracketRecord[]> = {};
  for (const table of BRACKET_TABLES) out[table] = (tables[table] ?? []).map((r) => canonicalRecord(r)).sort((a, b) => Number(a.id) - Number(b.id));
  return out;
};

const firstReady = async (storage: CrudInterface): Promise<BracketRecord | undefined> => {
  const all = ((await storage.select('match')) ?? []) as unknown as BracketRecord[];
  return all.filter((m) => m.status === 2).sort((a, b) => Number(a.id) - Number(b.id))[0];
};

/** One step per ready match: alternate winners, scores and a forfeit, as separate units of work. */
const playSteps = (count: number): Step[] =>
  Array.from({ length: count }, (_, i): Step => async (manager, storage) => {
    const next = await firstReady(storage);
    if (!next) return;
    if (i % 5 === 3) await manager.update.match({ id: next.id as number, opponent2: { forfeit: true } });
    else if (i % 2 === 0) await manager.update.match({ id: next.id as number, opponent1: { score: 2, result: 'win' }, opponent2: { score: 1, result: 'loss' } });
    else await manager.update.match({ id: next.id as number, opponent1: { score: 0, result: 'loss' }, opponent2: { score: 2, result: 'win' } });
  });

const participants = (n: number): Step => async (_m, storage) => {
  await storage.insert('participant', Array.from({ length: n }, (_, i) => ({ id: i + 1, tournament_id: 'c1', name: `reg${i + 1}` })) as never);
};

const runReference = async (steps: Step[]): Promise<Record<string, BracketRecord[]>> => {
  const memory = new InMemoryDatabase();
  const storage = memory as unknown as CrudInterface;
  const manager = new BracketsManager(storage);
  for (const step of steps) await step(manager, storage);
  return normalize((memory as unknown as { data: Record<string, BracketRecord[]> }).data);
};

const runDynamo = async (steps: Step[], bulkSteps: ReadonlySet<number>): Promise<Record<string, BracketRecord[]>> => {
  const client = createFakeDocumentClient();
  await ensureTable(client, 'parity');
  const table = new Table(client, 'parity');
  const scope = scopeOf('c1');
  let op = 0;
  for (const [index, step] of steps.entries()) {
    const session = await BracketSession.load(table, T, scope);
    const storage = session.store.asCrud();
    await step(new BracketsManager(storage), storage);
    op += 1;
    await session.commit({ now: NOW, opId: `op${op}`, bulk: bulkSteps.has(index) });
  }
  const final = await BracketSession.load(table, T, scope);
  expect(final.meta?.state).toBe('ready');
  expect(final.version).toBe(steps.length);
  return normalize(final.store.snapshot());
};

const cases: Record<string, { steps: Step[]; bulk: number[] }> = {
  'double elimination with grand final reset, 8 players': {
    steps: [
      participants(8),
      async (manager) => {
        await manager.create.stage({
          tournamentId: 'c1',
          name: 'DE',
          type: 'double_elimination',
          seedingIds: [1, 2, 3, 4, 5, 6, 7, 8],
          settings: { seedOrdering: ['inner_outer'], grandFinal: 'double' },
        });
      },
      ...playSteps(8),
      async (manager, storage) => {
        // Reset the most recently completed match that brackets-manager still allows to reset.
        const all = ((await storage.select('match')) ?? []) as unknown as BracketRecord[];
        const done = all.filter((m) => m.status === 4).sort((a, b) => Number(b.id) - Number(a.id))[0];
        if (done) await manager.reset.matchResults(done.id as number);
      },
      ...playSteps(8),
    ],
    bulk: [1, 10],
  },
  'round robin, 2 pools of 5 with updates and a score edit': {
    steps: [
      participants(10),
      async (manager) => {
        await manager.create.stage({
          tournamentId: 'c1',
          name: 'RR',
          type: 'round_robin',
          seedingIds: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
          settings: { seedOrdering: ['groups.effort_balanced'], groupCount: 2 },
        });
      },
      ...playSteps(12),
      async (manager, storage) => {
        const all = ((await storage.select('match')) ?? []) as unknown as BracketRecord[];
        const done = all.filter((m) => m.status === 4).sort((a, b) => Number(b.id) - Number(a.id))[0];
        if (done) await manager.update.match({ id: done.id as number, opponent1: { score: 2 }, opponent2: { score: 0 } });
      },
      ...playSteps(8),
    ],
    bulk: [1, 5],
  },
};

describe('brackets-manager on DynamoDB (load, mutate, flush per step) matches brackets-memory-db', () => {
  for (const [name, { steps, bulk }] of Object.entries(cases)) {
    it(name, async () => {
      const reference = await runReference(steps);
      const dynamo = await runDynamo(steps, new Set(bulk));
      expect(reference.match.filter((m) => Number(m.status) >= 4).length).toBeGreaterThanOrEqual(8);
      expect(dynamo).toEqual(reference);
    });
  }
});
