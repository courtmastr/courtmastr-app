// @vitest-environment node
// Parity of the DynamoUnitOfWorkStorage in-memory store with brackets-memory-db (the reference CrudInterface):
// the same brackets-manager calls must produce the same records, for every format CourtMastr generates.
import { BracketsManager, type CrudInterface } from 'brackets-manager';
import { InMemoryDatabase } from 'brackets-memory-db';
import { describe, expect, it } from 'vitest';
import { BRACKET_TABLES } from '../src/data/bracket/scope';
import { canonicalRecord, persistedRecord, UnitOfWorkStore, type BracketRecord, type BracketTables } from '../src/data/bracket/uow-storage';

type Scenario = (manager: BracketsManager, storage: CrudInterface) => Promise<void>;

const participants = (n: number, tournament = 'cat1'): Record<string, unknown>[] =>
  Array.from({ length: n }, (_, i) => ({ id: i + 1, tournament_id: tournament, name: `reg${i + 1}` }));

const normalize = (tables: Record<string, BracketRecord[]>): Record<string, BracketRecord[]> => {
  const out: Record<string, BracketRecord[]> = {};
  for (const table of BRACKET_TABLES) {
    out[table] = (tables[table] ?? []).map((r) => canonicalRecord(r)).sort((a, b) => Number(a.id) - Number(b.id));
  }
  return out;
};

const run = async (scenario: Scenario): Promise<{ reference: Record<string, BracketRecord[]>; uow: Record<string, BracketRecord[]>; store: UnitOfWorkStore }> => {
  const memory = new InMemoryDatabase();
  const memoryStorage = memory as unknown as CrudInterface;
  await scenario(new BracketsManager(memoryStorage), memoryStorage);
  const store = new UnitOfWorkStore();
  const uowStorage = store.asCrud();
  await scenario(new BracketsManager(uowStorage), uowStorage);
  const reference = normalize((memory as unknown as { data: Record<string, BracketRecord[]> }).data);
  return { reference, uow: normalize(store.snapshot()), store };
};

const completeFirstReady = async (manager: BracketsManager, storage: CrudInterface, count: number, stageId?: number): Promise<void> => {
  for (let i = 0; i < count; i++) {
    const all = ((await storage.select('match')) ?? []) as unknown as BracketRecord[];
    const next = all
      .filter((m) => m.status === 2 && (stageId === undefined || m.stage_id === stageId))
      .sort((a, b) => Number(a.id) - Number(b.id))[0];
    if (!next) return;
    await manager.update.match({ id: next.id as number, opponent1: { score: 2, result: 'win' }, opponent2: { score: i % 2 } });
  }
};

const scenarios: Record<string, Scenario> = {
  'single elimination with byes': async (manager, storage) => {
    await storage.insert('participant', participants(6) as never);
    await manager.create.stage({
      tournamentId: 'cat1',
      name: 'Singles',
      type: 'single_elimination',
      seedingIds: [1, 2, 3, 4, 5, 6, null, null],
      settings: { seedOrdering: ['inner_outer'] },
    });
    await completeFirstReady(manager, storage, 4);
  },
  'double elimination with grand final': async (manager, storage) => {
    await storage.insert('participant', participants(8) as never);
    await manager.create.stage({
      tournamentId: 'cat1',
      name: 'Doubles',
      type: 'double_elimination',
      seedingIds: [1, 2, 3, 4, 5, 6, 7, 8],
      settings: { seedOrdering: ['inner_outer'], grandFinal: 'double' },
    });
    await completeFirstReady(manager, storage, 9);
  },
  'round robin pools': async (manager, storage) => {
    await storage.insert('participant', participants(7) as never);
    await manager.create.stage({
      tournamentId: 'cat1',
      name: 'Pools',
      type: 'round_robin',
      seedingIds: [1, 2, 3, 4, 5, 6, 7, null],
      settings: { seedOrdering: ['groups.effort_balanced'], groupCount: 2 },
    });
    await completeFirstReady(manager, storage, 5);
  },
  'pool to elimination, then a reset': async (manager, storage) => {
    await storage.insert('participant', participants(8) as never);
    await manager.create.stage({
      tournamentId: 'cat1',
      name: 'Cat - Pool Play',
      type: 'round_robin',
      seedingIds: [1, 2, 3, 4, 5, 6, 7, 8],
      settings: { seedOrdering: ['groups.effort_balanced'], groupCount: 2 },
    });
    await completeFirstReady(manager, storage, 12, 0);
    await manager.create.stage({
      tournamentId: 'cat1',
      name: 'Cat - Elimination',
      type: 'single_elimination',
      seedingIds: [1, 5, 2, 6],
      settings: { seedOrdering: ['inner_outer'] },
    });
    await completeFirstReady(manager, storage, 1, 1);
    const elimination = ((await storage.select('match', { stage_id: 1 })) ?? []) as unknown as BracketRecord[];
    const done = elimination.find((m) => m.status === 4);
    if (done) await manager.reset.matchResults(done.id as number);
  },
  'level bracket delete and regenerate': async (manager, storage) => {
    await storage.insert('participant', participants(5, 'cat1:lvl1') as never);
    const stage = await manager.create.stage({
      tournamentId: 'cat1:lvl1',
      name: 'Level 1',
      type: 'single_elimination',
      seedingIds: [1, 2, 3, 4, 5, null, null, null],
      settings: { seedOrdering: ['inner_outer'] },
    });
    await manager.delete.stage(stage.id);
    await manager.create.stage({
      tournamentId: 'cat1:lvl1',
      name: 'Level 1',
      type: 'single_elimination',
      seedingIds: [1, 2, 3, 4, 5, null, null, null],
      settings: { seedOrdering: ['inner_outer'] },
    });
  },
};

describe('DynamoUnitOfWorkStorage parity with brackets-memory-db', () => {
  for (const [name, scenario] of Object.entries(scenarios)) {
    it(name, async () => {
      const { reference, uow } = await run(scenario);
      expect(reference.match.length).toBeGreaterThan(0);
      if (name !== 'level bracket delete and regenerate') {
        expect(reference.match.some((m) => m.status === 4)).toBe(true);
        expect(uow).toEqual(reference);
      }
      else {
        // Deleted ids are never reused (monotonic META.nextId); everything else matches the reference.
        const strip = (tables: Record<string, BracketRecord[]>): unknown =>
          Object.fromEntries(Object.entries(tables).map(([t, rows]) => [t, rows.map(({ id: _id, ...rest }) => ({ ...rest, stage_id: undefined, round_id: undefined, group_id: undefined, parent_id: undefined }))]));
        expect(strip(uow)).toEqual(strip(reference));
        expect(Math.min(...uow.match.map((m) => Number(m.id)))).toBeGreaterThanOrEqual(7);
      }
    });
  }

  it('round-trips through the persisted form (FKs as strings) without changing a record', async () => {
    const { store } = await run(scenarios['double elimination with grand final']);
    const snapshot = store.snapshot();
    const persisted: Partial<BracketTables> = {};
    for (const table of BRACKET_TABLES) {
      persisted[table] = snapshot[table].map((r) => persistedRecord(r) as BracketRecord);
      for (const r of persisted[table] ?? []) {
        if (r.stage_id !== undefined) expect(typeof r.stage_id).toBe('string');
        expect(typeof r.id).toBe('number');
      }
    }
    const reloaded = new UnitOfWorkStore(persisted, store.nextIds);
    expect(reloaded.snapshot()).toEqual(snapshot);
  });

  it('compares ids and references as strings and keeps counters monotonic', async () => {
    const store = new UnitOfWorkStore({ match: [{ id: 3, stage_id: '0', round_id: '1', number: 1 }] }, { match: 10 });
    expect(store.select('match', '3')).toMatchObject({ id: 3, stage_id: 0 });
    expect(store.select('match', { stage_id: '0', group_id: undefined })).toHaveLength(1);
    expect(store.insert('match', { stage_id: 0 })).toBe(10);
    store.delete('match', { id: 10 });
    expect(store.insert('match', { stage_id: 0 })).toBe(11);
    expect(store.update('match', 99, { id: 99 })).toBe(false);
  });
});
