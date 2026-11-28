// The in-memory half of `DynamoUnitOfWorkStorage` (DDB 4.2): brackets-manager's CrudInterface served from the
// records of one scope that were loaded with a single strong Query. Every call works on memory; the session
// (bracket-session.ts) diffs the result against what was loaded and flushes it in one commit.
//
// Semantics follow brackets-memory-db (the reference adapter), with the DDB 4.2 normalizations:
//   - ids and foreign keys are compared as strings (`String(a) === String(b)`); in memory they are canonical
//     numbers whenever they look numeric, because brackets-manager itself compares some of them with `===`
//     (base/getter.js `round.group_id === group.id`). They are persisted as strings (FK) / their own type (id).
//   - `insert` allocates numeric ids from a per-table counter (META.nextId) that never goes backwards, so a deleted
//     id is never reused by a later generation (MREF and MatchState keys stay unambiguous).
//   - `select` by filter ignores filter keys whose value is undefined.
//   - results are deep copies, so brackets-manager can never mutate stored state behind the diff.
import type { CrudInterface } from 'brackets-manager';
import { BRACKET_TABLES, type BracketTable } from './scope';

export type BracketId = number | string;

export interface BracketRecord {
  id: BracketId;
  [key: string]: unknown;
}

export type BracketTables = Record<BracketTable, BracketRecord[]>;
export type NextIds = Record<BracketTable, number>;

const NUMERIC = /^\d{1,15}$/;
const OPPONENT_KEYS = new Set(['opponent1', 'opponent2']);

/** `id` and every `*_id` except `tournament_id`, whose value is a category id (or `c:l`), never a number. */
export const isReferenceKey = (key: string): boolean => key === 'id' || (key.endsWith('_id') && key !== 'tournament_id');

const canonicalId = (value: unknown): unknown => (typeof value === 'string' && NUMERIC.test(value) ? Number(value) : value);

const clone = <T>(value: T): T => structuredClone(value);

/** Canonical in-memory form: numeric-looking ids and references become numbers (also `opponentN.id`). */
export const canonicalRecord = (record: Record<string, unknown>): BracketRecord => {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined) continue;
    if (isReferenceKey(key)) out[key] = canonicalId(value);
    else if (OPPONENT_KEYS.has(key) && value && typeof value === 'object' && !Array.isArray(value)) {
      const opponent: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) if (v !== undefined) opponent[k] = k === 'id' ? canonicalId(v) : clone(v);
      out[key] = opponent;
    } else out[key] = clone(value);
  }
  return out as BracketRecord;
};

/** Persisted form (DDB 4.1): foreign keys as strings, `id` keeps its own type. */
export const persistedRecord = (record: BracketRecord): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined) continue;
    if (key !== 'id' && isReferenceKey(key)) out[key] = value === null ? null : String(value);
    else if (OPPONENT_KEYS.has(key) && value && typeof value === 'object') {
      const opponent: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) if (v !== undefined) opponent[k] = k === 'id' && v !== null ? String(v) : clone(v);
      out[key] = opponent;
    } else out[key] = clone(value);
  }
  return out;
};

const sameReference = (a: unknown, b: unknown): boolean => {
  if (a === null || a === undefined || b === null || b === undefined) return a === b;
  return String(a) === String(b);
};

const matches = (entry: BracketRecord, filter: Record<string, unknown>): boolean => {
  for (const [key, expected] of Object.entries(filter)) {
    if (expected === undefined) continue;
    const actual = entry[key];
    if (isReferenceKey(key) ? !sameReference(actual, expected) : actual !== expected) return false;
  }
  return true;
};

const emptyTables = (): BracketTables => ({ participant: [], stage: [], group: [], round: [], match: [], match_game: [] });
const zeroIds = (): NextIds => ({ participant: 0, stage: 0, group: 0, round: 0, match: 0, match_game: 0 });

export class UnitOfWorkStore {
  private readonly data: BracketTables = emptyTables();
  private readonly counters: NextIds = zeroIds();

  constructor(initial: Partial<BracketTables> = {}, nextId: Partial<NextIds> = {}) {
    for (const table of BRACKET_TABLES) {
      this.data[table] = (initial[table] ?? []).map((r) => canonicalRecord(r));
      const maxExisting = Math.max(-1, ...this.data[table].map((r) => (typeof r.id === 'number' ? r.id : -1)));
      this.counters[table] = Math.max(nextId[table] ?? 0, maxExisting + 1);
    }
  }

  /** Current records (deep copies), per table. */
  snapshot(): BracketTables {
    const out = emptyTables();
    for (const table of BRACKET_TABLES) out[table] = this.data[table].map((r) => clone(r));
    return out;
  }

  get nextIds(): NextIds {
    return { ...this.counters };
  }

  records(table: BracketTable): readonly BracketRecord[] {
    return this.data[table];
  }

  private allocate(table: BracketTable, value: Record<string, unknown>): BracketRecord {
    const allocated = this.counters[table];
    const record = canonicalRecord({ id: allocated, ...value });
    this.counters[table] = Math.max(allocated + 1, typeof record.id === 'number' ? record.id + 1 : allocated + 1);
    this.data[table].push(record);
    return record;
  }

  insert(table: BracketTable, values: Record<string, unknown> | Record<string, unknown>[]): number | boolean {
    if (Array.isArray(values)) {
      for (const value of values) this.allocate(table, value);
      return true;
    }
    const record = this.allocate(table, values);
    return typeof record.id === 'number' ? record.id : Number(record.id);
  }

  select(table: BracketTable, arg?: BracketId | Record<string, unknown>): BracketRecord | BracketRecord[] | null {
    if (arg === undefined) return this.data[table].map((r) => clone(r));
    if (typeof arg === 'number' || typeof arg === 'string') {
      const found = this.data[table].find((r) => sameReference(r.id, arg));
      return found ? clone(found) : null;
    }
    return this.data[table].filter((r) => matches(r, arg)).map((r) => clone(r));
  }

  update(table: BracketTable, arg: BracketId | Record<string, unknown>, value: Record<string, unknown>): boolean {
    if (typeof arg === 'number' || typeof arg === 'string') {
      const index = this.data[table].findIndex((r) => sameReference(r.id, arg));
      if (index === -1) return false;
      this.data[table][index] = canonicalRecord({ ...value, id: this.data[table][index].id });
      return true;
    }
    const patch = canonicalRecord({ id: 0, ...value });
    delete (patch as Partial<BracketRecord>).id;
    for (const existing of this.data[table].filter((r) => matches(r, arg))) {
      for (const [key, next] of Object.entries(patch)) {
        const current = existing[key];
        // Level-2 merge for opponent objects, plain assignment otherwise (brackets-memory-db behaviour).
        if (current && typeof current === 'object' && typeof next === 'object') Object.assign(current, next === null ? null : clone(next));
        else existing[key] = clone(next);
      }
    }
    return true;
  }

  delete(table: BracketTable, filter?: Record<string, unknown>): boolean {
    if (!filter) {
      this.data[table] = [];
      return true;
    }
    this.data[table] = this.data[table].filter((r) => !matches(r, filter));
    return true;
  }

  /** The brackets-manager storage view of this store. */
  asCrud(): CrudInterface {
    const crud = {
      insert: async (table: BracketTable, values: Record<string, unknown> | Record<string, unknown>[]) => this.insert(table, values),
      select: async (table: BracketTable, arg?: BracketId | Record<string, unknown>) => this.select(table, arg),
      update: async (table: BracketTable, arg: BracketId | Record<string, unknown>, value: Record<string, unknown>) => this.update(table, arg, value),
      delete: async (table: BracketTable, filter?: Record<string, unknown>) => this.delete(table, filter),
    };
    // The overloaded CrudInterface signatures are satisfied by these untyped-record implementations.
    return crud as unknown as CrudInterface;
  }
}
