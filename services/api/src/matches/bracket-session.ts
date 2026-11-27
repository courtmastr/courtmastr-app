// DynamoUnitOfWorkStorage (DDB 4.2): load a bracket scope with one strong Query, run brackets-manager against the
// in-memory store, then flush the difference in one commit.
//
//   transactional mode  (<= 100 items with the caller's extra items): one TransactWriteItems. Every changed item is
//                       conditioned on the `ver` that was loaded (new items on attribute_not_exists) and the scope
//                       header on `ver = :loaded AND state = ready`, which serializes all bracket mutations of a scope.
//   bulk mode           (generation, regeneration, deletion, large corrections): lease on META
//                       (state=generating, lock {opId, leaseUntil}) taken with ConditionChecks of the finalize
//                       conditions; then every existing MatchState the flush rewrites or deletes is fenced
//                       (SET bulkLease IF ver = :loaded): a fence that fails means a direct writer (point, start,
//                       court) moved the match after the load, so the flush releases the lease and retries instead of
//                       clobbering it, and a fenced match refuses direct writers with 409 BRACKET_BUSY. Then
//                       BatchWriteItem chunks of 25 with deterministic keys (a Put clears the fence), then one
//                       finalize transaction (state=ready, ver+1, REMOVE lock IF lock.opId = :op) that also carries
//                       the caller's items (category, audit, idempotency).
import { BracketsManager } from 'brackets-manager';
import { ApiError, errors } from '../http/problem';
import { canonicalJson } from '../middleware/idempotency';
import { keys, type TableKey } from '../data/keys';
import { isConditionalCheckFailed, type Item, type Table } from '../data/table';
import { TransactionConflictError, TransactionTooLargeError, transaction, type Transaction } from '../data/transaction';
import { BRACKET_TABLES, bracketKeys, isBracketTable, parseScope, type BracketTable } from '../data/bracket/scope';
import { persistedRecord, UnitOfWorkStore, type BracketId, type BracketRecord, type BracketTables, type NextIds } from '../data/bracket/uow-storage';
import { BULK_LEASE_ATTRIBUTE, fromMatchStateItem, toMatchStateItem, type BulkLease, type MatchStateRecord } from './match-state';

export type ScopeState = 'ready' | 'generating' | 'deleting';

export interface BracketMeta {
  readonly ver: number;
  readonly state: ScopeState;
  readonly lock?: { readonly opId: string; readonly leaseUntil: string };
  readonly nextId: Partial<NextIds>;
  readonly generatedAt?: string;
  readonly generatedBy?: string;
  readonly createdAt: string;
}

/** Transactions hold at most 100 items; the rest of the budget is the caller's (court, audit, idempotency ...). */
const TRANSACTION_LIMIT = 100;
const LEASE_SECONDS = 120;

type PlannedWrite =
  | { readonly kind: 'put'; readonly item: Item; readonly expectedVer: number | null }
  | { readonly kind: 'delete'; readonly key: TableKey; readonly expectedVer: number | null };

export interface CommitOptions {
  readonly now: string;
  /** Unique id of this operation (lease owner). */
  readonly opId: string;
  /** Extra items the caller adds; also used to size the transactional path. */
  readonly decorate?: (tx: Transaction) => void;
  readonly reserve?: number;
  readonly generatedBy?: string;
  /** Force the lease path even for small writes (generation and deletion always use it above the limit). */
  readonly bulk?: boolean;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class BracketSession {
  private readonly states = new Map<string, MatchStateRecord>();
  private readonly deletedStates = new Set<string>();
  private readonly extraPuts = new Map<string, Item>();
  private readonly extraDeletes = new Map<string, TableKey>();

  private constructor(
    readonly table: Table,
    readonly tournamentId: string,
    readonly scope: string,
    readonly meta: BracketMeta | null,
    private readonly originals: Map<string, Item>,
    readonly store: UnitOfWorkStore,
  ) {
    for (const item of originals.values()) {
      if (item.type === 'MatchState') {
        const ms = fromMatchStateItem(item);
        this.states.set(ms.bracketMatchId, ms);
      }
    }
  }

  /** AP9: one strongly consistent Query over `<scope>#` (bracket records, MatchStates and the header). */
  static async load(table: Table, tournamentId: string, scope: string): Promise<BracketSession> {
    const items = await table.queryAll({
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
      ExpressionAttributeValues: { ':pk': keys.bracketPartition(tournamentId), ':prefix': bracketKeys.scopePrefix(scope) },
      ConsistentRead: true,
    });
    const originals = new Map<string, Item>();
    const tables: Partial<BracketTables> = {};
    let meta: BracketMeta | null = null;
    for (const item of items) {
      const sk = item.SK as string;
      if (item.type === 'BracketScope') {
        meta = item as unknown as BracketMeta;
        continue;
      }
      originals.set(sk, item);
      if (item.type === 'BracketRecord' && typeof item.table === 'string' && isBracketTable(item.table)) {
        (tables[item.table] ??= []).push(item.data as BracketRecord);
      }
    }
    return new BracketSession(table, tournamentId, scope, meta, originals, new UnitOfWorkStore(tables, meta?.nextId ?? {}));
  }

  get categoryId(): string {
    return parseScope(this.scope).categoryId;
  }

  get levelId(): string | null {
    return parseScope(this.scope).levelId;
  }

  get version(): number {
    return this.meta?.ver ?? 0;
  }

  get hasBracket(): boolean {
    return this.store.records('stage').length > 0;
  }

  /** Commands refuse a scope that is being generated or deleted (409 BRACKET_BUSY). */
  assertReady(now: string, options: { allowExpiredLease?: boolean } = {}): void {
    if (!this.meta || this.meta.state === 'ready') return;
    if (options.allowExpiredLease && this.meta.lock && this.meta.lock.leaseUntil < now) return;
    throw errors.conflict('BRACKET_BUSY', 'The bracket is being generated or deleted; retry shortly.');
  }

  manager(): BracketsManager {
    return new BracketsManager(this.store.asCrud());
  }

  /**
   * The brackets-manager id of a match, in its stored type: a number for API-generated brackets, the Firestore
   * auto-id string for migrated ones (B-01). Never `Number(bracketMatchId)`, which is NaN for a string id.
   */
  bracketMatchRecordId(bracketMatchId: string): BracketId {
    return this.store.records('match').find((m) => String(m.id) === bracketMatchId)?.id ?? bracketMatchId;
  }

  matchState(bracketMatchId: string): MatchStateRecord | undefined {
    const ms = this.states.get(bracketMatchId);
    return ms ? structuredClone(ms) : undefined;
  }

  matchStates(): MatchStateRecord[] {
    return [...this.states.values()].map((ms) => structuredClone(ms));
  }

  byApiMatchId(apiMatchId: string): MatchStateRecord | undefined {
    for (const ms of this.states.values()) if (ms.apiMatchId === apiMatchId) return structuredClone(ms);
    return undefined;
  }

  setMatchState(ms: MatchStateRecord): void {
    this.states.set(ms.bracketMatchId, structuredClone(ms));
    this.deletedStates.delete(ms.bracketMatchId);
  }

  deleteMatchState(bracketMatchId: string): void {
    this.states.delete(bracketMatchId);
    this.deletedStates.add(bracketMatchId);
  }

  /** The version a MatchState will have after this session commits (for the response, built before the commit). */
  projectedVersion(bracketMatchId: string): number {
    const sk = bracketKeys.matchState(this.tournamentId, this.scope, bracketMatchId).SK;
    const original = this.originals.get(sk);
    const current = this.states.get(bracketMatchId);
    if (!current) return 0;
    if (!original) return 1;
    const unchanged = canonicalJson(stripVolatile(toMatchStateItem(current))) === canonicalJson(stripVolatile(original));
    return unchanged ? (original.ver as number) : (original.ver as number) + 1;
  }

  /** An item outside the scope prefix written with this session (MatchRef). `create` puts it with attribute_not_exists. */
  putExtra(item: Item): void {
    this.extraPuts.set(`${item.PK as string}|${item.SK as string}`, item);
  }

  deleteExtra(key: TableKey): void {
    this.extraDeletes.set(`${key.PK}|${key.SK}`, key);
  }

  /** The difference between what was loaded and the current state, as conditioned writes. */
  plan(): PlannedWrite[] {
    const next = new Map<string, Item>();
    const snapshot = this.store.snapshot();
    for (const table of BRACKET_TABLES) {
      for (const record of snapshot[table]) next.set(bracketKeys.record(this.tournamentId, this.scope, table, record.id).SK, this.recordItem(table, record));
    }
    for (const ms of this.states.values()) next.set(bracketKeys.matchState(this.tournamentId, this.scope, ms.bracketMatchId).SK, toMatchStateItem(ms));

    const writes: PlannedWrite[] = [];
    for (const [sk, item] of next) {
      const original = this.originals.get(sk);
      if (original && canonicalJson(stripVolatile(original)) === canonicalJson(stripVolatile(item))) continue;
      const ver = original ? (original.ver as number) + 1 : 1;
      writes.push({ kind: 'put', item: { ...item, ver }, expectedVer: original ? (original.ver as number) : null });
    }
    for (const [sk, original] of this.originals) {
      if (next.has(sk)) continue;
      writes.push({ kind: 'delete', key: { PK: original.PK as string, SK: sk }, expectedVer: original.ver as number });
    }
    for (const item of this.extraPuts.values()) writes.push({ kind: 'put', item, expectedVer: null });
    for (const key of this.extraDeletes.values()) writes.push({ kind: 'delete', key, expectedVer: null });
    return writes;
  }

  private recordItem(table: BracketTable, record: BracketRecord): Item {
    return {
      ...bracketKeys.record(this.tournamentId, this.scope, table, record.id),
      type: 'BracketRecord',
      scope: this.scope,
      table,
      idType: typeof record.id === 'number' ? 'number' : 'string',
      data: persistedRecord(record),
    };
  }

  /** Flushes the session; see the file header for the two modes. Throws TransactionConflictError on a lost race. */
  async commit(options: CommitOptions): Promise<void> {
    const writes = this.plan();
    const reserve = options.reserve ?? 12;
    if (!options.bulk && writes.length + 1 + reserve <= TRANSACTION_LIMIT) {
      const tx = transaction(this.table);
      for (const write of writes) addWrite(tx, write);
      this.addMetaFinalize(tx, options, null);
      // The reserve is an estimate: a caller with more items than it (a correction cascading through many courts)
      // falls back to bulk mode instead of failing.
      let fits = true;
      try {
        options.decorate?.(tx);
      } catch (err) {
        if (!(err instanceof TransactionTooLargeError)) throw err;
        fits = false;
      }
      if (fits) {
        await tx.commit();
        return;
      }
    }
    // The finalize transaction is built first so the lease transaction can verify the caller's conditions (category
    // version, court holder, idempotency record ...): a foreseeable finalize failure then aborts before anything is
    // batch-written, instead of leaving a half-written scope behind a held lease.
    const finalize = transaction(this.table);
    this.addMetaFinalize(finalize, options, options.opId);
    options.decorate?.(finalize);
    const lock = await this.takeLease(options, finalize.conditionChecks().slice(1));
    await this.fenceMatchStates(writes, lock);
    await this.table.batchWrite(writes.map((w) => (w.kind === 'put' ? { put: w.item } : { delete: w.key })));
    await finalize.commit();
  }

  private metaItem(options: CommitOptions, ver: number, extra: Item): Item {
    const { categoryId, levelId } = parseScope(this.scope);
    return {
      ...bracketKeys.meta(this.tournamentId, this.scope),
      type: 'BracketScope',
      tournamentId: this.tournamentId,
      scope: this.scope,
      categoryId,
      levelId,
      ver,
      nextId: this.store.nextIds,
      createdAt: this.meta?.createdAt ?? options.now,
      updatedAt: options.now,
      ...extra,
    };
  }

  private addMetaFinalize(tx: Transaction, options: CommitOptions, leaseOwner: string | null): void {
    const key = bracketKeys.meta(this.tournamentId, this.scope);
    const generated = options.generatedBy ? { generatedAt: options.now, generatedBy: options.generatedBy } : {};
    if (leaseOwner === null && !this.meta) {
      tx.put(this.metaItem(options, 1, { state: 'ready', ...generated }), { condition: 'attribute_not_exists(PK)' });
      return;
    }
    const names: Record<string, string> = { '#ver': 'ver', '#state': 'state', '#nextId': 'nextId', '#updatedAt': 'updatedAt' };
    const values: Record<string, unknown> = { ':nextVer': this.version + 1, ':ready': 'ready', ':nextId': this.store.nextIds, ':now': options.now };
    const sets = ['#ver = :nextVer', '#state = :ready', '#nextId = :nextId', '#updatedAt = :now'];
    if (options.generatedBy) {
      names['#ga'] = 'generatedAt';
      names['#gb'] = 'generatedBy';
      values[':gb'] = options.generatedBy;
      sets.push('#ga = :now', '#gb = :gb');
    }
    let condition: string;
    let expression = `SET ${sets.join(', ')}`;
    if (leaseOwner === null) {
      condition = '#ver = :expectedVer AND #state = :ready';
      values[':expectedVer'] = this.version;
    } else {
      names['#lock'] = 'lock';
      names['#op'] = 'opId';
      values[':op'] = leaseOwner;
      condition = '#lock.#op = :op';
      expression += ' REMOVE #lock';
    }
    tx.update(key, expression, { condition, names, values }, leaseOwner === null ? undefined : () => errors.conflict('BRACKET_BUSY', 'Another operation took over the bracket lease.'));
  }

  /** Takes the scope lease together with `checks` (the finalize conditions) in one transaction. */
  private async takeLease(options: CommitOptions, checks: ReturnType<Transaction['conditionChecks']>): Promise<BulkLease> {
    const leaseUntil = new Date(Date.parse(options.now) + LEASE_SECONDS * 1000).toISOString();
    const lock = { opId: options.opId, leaseUntil };
    const busy = (): ApiError => errors.conflict('BRACKET_BUSY', 'The bracket is being generated or deleted; retry shortly.');
    const tx = transaction(this.table);
    if (!this.meta) {
      tx.put(this.metaItem(options, 0, { state: 'generating', lock }), { condition: 'attribute_not_exists(PK)' }, busy);
    } else {
      tx.update(
        bracketKeys.meta(this.tournamentId, this.scope),
        'SET #lock = :lock, #state = :generating',
        {
          condition: '#ver = :expectedVer AND (attribute_not_exists(#lock) OR #lock.#lu < :now)',
          names: { '#lock': 'lock', '#state': 'state', '#ver': 'ver', '#lu': 'leaseUntil' },
          values: { ':lock': lock, ':generating': 'generating', ':expectedVer': this.version, ':now': options.now },
        },
        busy,
      );
    }
    for (const check of checks) tx.raw(check.item, check.onConditionFailed);
    await tx.commit();
    return lock;
  }

  /**
   * Fences every existing MatchState the bulk flush overwrites or deletes (conditioned on the loaded `ver`). Direct
   * writers condition on the fence, so none can land between here and the batch write. A fence that fails means a
   * direct writer moved the match after the load: the fences and the lease are released and the unit of work is
   * retried on fresh state (TransactionConflictError, withScopeRetry) instead of clobbering that write.
   */
  private async fenceMatchStates(writes: readonly PlannedWrite[], lock: BulkLease): Promise<void> {
    const targets = writes.flatMap((w) => {
      const key = w.kind === 'put' ? { PK: w.item.PK as string, SK: w.item.SK as string } : w.key;
      return w.expectedVer !== null && this.isMatchStateKey(key) ? [{ key, expectedVer: w.expectedVer }] : [];
    });
    if (targets.length === 0) return;
    const results = await Promise.allSettled(
      targets.map(({ key, expectedVer }) =>
        this.table.update({
          Key: { ...key },
          UpdateExpression: 'SET #fence = :fence',
          ConditionExpression: '#ver = :expectedVer',
          ExpressionAttributeNames: { '#fence': BULK_LEASE_ATTRIBUTE, '#ver': 'ver' },
          ExpressionAttributeValues: { ':fence': lock, ':expectedVer': expectedVer },
        }),
      ),
    );
    const failures = results.flatMap((r) => (r.status === 'rejected' ? [r.reason as unknown] : []));
    if (failures.length === 0) return;
    const fenced = targets.filter((_, index) => results[index].status === 'fulfilled').map((t) => t.key);
    await Promise.allSettled(
      fenced.map((key) =>
        this.table.update({
          Key: { ...key },
          UpdateExpression: 'REMOVE #fence',
          ConditionExpression: '#fence.#op = :op',
          ExpressionAttributeNames: { '#fence': BULK_LEASE_ATTRIBUTE, '#op': 'opId' },
          ExpressionAttributeValues: { ':op': lock.opId },
        }),
      ),
    );
    await this.releaseLease(lock);
    const unexpected = failures.find((err) => !isConditionalCheckFailed(err));
    if (unexpected) throw unexpected;
    throw new TransactionConflictError(-1, ['MatchStateChanged']);
  }

  private isMatchStateKey(key: TableKey): boolean {
    return key.SK.startsWith(`${bracketKeys.scopePrefix(this.scope)}MS#`);
  }

  /** Gives the lease back unchanged (an aborted bulk flush wrote nothing): the scope is as it was loaded. */
  private async releaseLease(lock: BulkLease): Promise<void> {
    const key = { ...bracketKeys.meta(this.tournamentId, this.scope) };
    const names = { '#lock': 'lock', '#op': 'opId', '#state': 'state' };
    if (!this.meta) {
      await this.table.delete({ Key: key, ConditionExpression: '#lock.#op = :op', ExpressionAttributeNames: { '#lock': 'lock', '#op': 'opId' }, ExpressionAttributeValues: { ':op': lock.opId } });
      return;
    }
    const previous = this.meta.lock;
    await this.table.update({
      Key: key,
      UpdateExpression: previous ? 'SET #state = :state, #lock = :previous' : 'SET #state = :state REMOVE #lock',
      ConditionExpression: '#lock.#op = :op',
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: { ':state': this.meta.state, ':op': lock.opId, ...(previous ? { ':previous': previous } : {}) },
    });
  }
}

/** A changed `ver` (or a leftover bulk fence) alone never makes an item dirty. */
const stripVolatile = (item: Item): Item => {
  const { ver: _ver, [BULK_LEASE_ATTRIBUTE]: _fence, ...rest } = item;
  return rest;
};

const addWrite = (tx: Transaction, write: PlannedWrite): void => {
  if (write.kind === 'put') {
    if (write.expectedVer === null) tx.put(write.item, { condition: 'attribute_not_exists(PK)' });
    else tx.put(write.item, { condition: '#ver = :expectedVer', names: { '#ver': 'ver' }, values: { ':expectedVer': write.expectedVer } });
    return;
  }
  if (write.expectedVer === null) tx.delete(write.key);
  else tx.delete(write.key, { condition: '#ver = :expectedVer', names: { '#ver': 'ver' }, values: { ':expectedVer': write.expectedVer } });
};

/**
 * Runs a load-mutate-flush unit of work, retrying lost races (another mutation of the same scope committed first)
 * with jitter, up to 3 retries (DDB 4.2 step 3). Client errors (ApiError) are never retried.
 */
export const withScopeRetry = async <T>(work: (attempt: number) => Promise<T>, attempts = 4): Promise<T> => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await work(attempt);
    } catch (err) {
      if (!(err instanceof TransactionConflictError) || attempt >= attempts - 1) throw err;
      await sleep(5 + Math.floor(Math.random() * 20) * (attempt + 1));
    }
  }
};
