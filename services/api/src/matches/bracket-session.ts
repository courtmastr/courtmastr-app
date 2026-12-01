// DynamoUnitOfWorkStorage (DDB 4.2): load a bracket scope with one strong Query, run brackets-manager against the
// in-memory store, then flush the difference in one commit.
//
//   transactional mode  (<= 100 items with the caller's extra items): one TransactWriteItems. Every changed item is
//                       conditioned on the `ver` that was loaded (new items on attribute_not_exists) and the scope
//                       header on `ver = :loaded AND state = ready`, which serializes all bracket mutations of a scope.
//   bulk mode           (generation, regeneration, deletion, large corrections): lease on META
//                       (state=generating, lock {opId, leaseUntil, journal}) taken with ConditionChecks of the finalize
//                       conditions; then every existing MatchState the flush rewrites or deletes is fenced
//                       (SET bulkLease IF ver = :loaded): a fence that fails means a direct writer (point, start,
//                       court) moved the match after the load, so the flush releases the lease and retries instead of
//                       clobbering it, and a fenced match refuses direct writers with 409 BRACKET_BUSY. Then the undo
//                       journal (B-03): the original of every key the flush puts or deletes (or "absent") in chunk
//                       items `JRNL#<scope>#<opId>#<n>`, and the lease's journal marker is armed. Only then
//                       BatchWriteItem chunks of 25 with deterministic keys (a Put clears the fence), then one
//                       finalize transaction (state=ready, ver+1, REMOVE lock IF lock.opId = :op) that also carries
//                       the caller's items (category, audit, idempotency); the journal chunks are deleted after it.
//   recovery            a write command that finds the scope not ready with an EXPIRED journaled lease
//                       (loadForWrite) claims the lease, puts back every journaled original and deletes every key
//                       journaled as absent (each write conditioned on the state it classified), returns the header to
//                       its pre-flush state and version, and drops the journal. A journal whose keys moved in a way it
//                       cannot explain (a direct writer after the lease expired) is not guessed at: BRACKET_BUSY stays.
import { createHash, randomUUID } from 'node:crypto';
import { BracketsManager } from 'brackets-manager';
import { ApiError, errors } from '../http/problem';
import { canonicalJson } from '../middleware/idempotency';
import { keys, type TableKey } from '../data/keys';
import { isConditionalCheckFailed, type Item, type Table } from '../data/table';
import { TTL_ATTRIBUTE } from '../data/table-schema';
import { TransactionConflictError, TransactionTooLargeError, transaction, type Transaction } from '../data/transaction';
import { BRACKET_TABLES, bracketKeys, isBracketTable, parseScope, type BracketTable } from '../data/bracket/scope';
import { persistedRecord, UnitOfWorkStore, type BracketId, type BracketRecord, type BracketTables, type NextIds } from '../data/bracket/uow-storage';
import { BULK_LEASE_ATTRIBUTE, PLAN_CLAIM_ATTRIBUTE, fromMatchStateItem, toMatchStateItem, type BulkLease, type MatchStateRecord } from './match-state';

export type ScopeState = 'ready' | 'generating' | 'deleting';

/** The scope header as it was before a bulk flush took its lease: what a release or a recovery puts back. */
export interface ScopeHeaderSnapshot {
  readonly existed: boolean;
  readonly state?: ScopeState;
  readonly lock?: ScopeLock;
}

/** Undo-journal marker of a bulk flush (B-03), carried by its lease. */
export interface JournalMarker {
  /** The flush that owns the journal chunks and the MatchState fences (a recoverer's claim keeps it). */
  readonly opId: string;
  /** Set, with `chunks`, once every chunk is written and before the first destructive batch. */
  readonly armed: boolean;
  readonly chunks: number;
  readonly prev: ScopeHeaderSnapshot;
}

export interface ScopeLock {
  readonly opId: string;
  readonly leaseUntil: string;
  readonly journal?: JournalMarker;
}

export interface BracketMeta {
  readonly ver: number;
  readonly state: ScopeState;
  readonly lock?: ScopeLock;
  readonly nextId: Partial<NextIds>;
  readonly generatedAt?: string;
  readonly generatedBy?: string;
  /**
   * Stages whose results a later draw was made from (spec 04 decision 11): pool stage id -> draw ids
   * (`elim-<stageId>`, `levels-<categoryId>`). Only on a category scope header.
   */
  readonly usedStages?: UsedStages;
  readonly createdAt: string;
}

export type UsedStages = Readonly<Record<string, readonly string[]>>;

/** Transactions hold at most 100 items; the rest of the budget is the caller's (court, audit, idempotency ...). */
const TRANSACTION_LIMIT = 100;
const LEASE_SECONDS = 120;
/** Journal chunk payload budget: under the 400 KB item limit with room for the chunk's own attributes. */
const JOURNAL_CHUNK_BYTES = 300_000;
/** Backstop for chunks a crashed cleanup left behind (a successful flush or recovery deletes them at once). */
const JOURNAL_TTL_SECONDS = 30 * 24 * 3600;
const RESTORE_CONCURRENCY = 25;

type PlannedWrite =
  | { readonly kind: 'put'; readonly item: Item; readonly expectedVer: number | null }
  | { readonly kind: 'delete'; readonly key: TableKey; readonly expectedVer: number | null };

/** One key of an undo journal. */
export interface JournalEntry {
  readonly key: TableKey;
  /** The item as the flush loaded it (null: the key did not exist). */
  readonly before: Item | null;
  /** Fingerprint of the item the flush puts there (null: the flush deletes the key). */
  readonly after: string | null;
}

interface Guard {
  readonly condition: string;
  readonly names?: Record<string, string>;
  readonly values?: Record<string, unknown>;
}

export type RestoreStep =
  | { readonly kind: 'put'; readonly item: Item; readonly guard: Guard }
  | { readonly kind: 'delete'; readonly key: TableKey; readonly guard: Guard };

export type RecoveryOutcome = 'none' | 'recovered' | 'unrecoverable';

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
  /** loadForWrite found an expired journaled lease it must not recover (see recoverExpiredJournal). */
  private journalUnrecoverable = false;
  private nextUsedStages: UsedStages | undefined;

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

  /**
   * The load every write command uses (B-03): a scope left `generating` by a bulk flush that died with its lease
   * expired is first rolled back from that flush's undo journal, then loaded again. Reads keep using `load`.
   */
  static async loadForWrite(table: Table, tournamentId: string, scope: string, now: string): Promise<BracketSession> {
    const session = await BracketSession.load(table, tournamentId, scope);
    const outcome = await session.recoverExpiredJournal(now);
    if (outcome === 'recovered') return BracketSession.load(table, tournamentId, scope);
    if (outcome === 'unrecoverable') session.journalUnrecoverable = true;
    return session;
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

  /** The used mark of this scope header, with this session's change (spec 04 decision 11). */
  get usedStages(): UsedStages {
    return this.nextUsedStages ?? this.meta?.usedStages ?? {};
  }

  /** Written with the header in the commit; the header version moves with it, so a reader that ranked the pool fails. */
  setUsedStages(used: UsedStages): void {
    this.nextUsedStages = used;
  }

  get hasBracket(): boolean {
    return this.store.records('stage').length > 0;
  }

  /**
   * Commands refuse a scope that is being generated or deleted (409 BRACKET_BUSY). Generation and deletion may take
   * over an expired lease, but not a journaled one loadForWrite can still roll back.
   */
  assertReady(now: string, options: { allowExpiredLease?: boolean } = {}): void {
    if (!this.meta || this.meta.state === 'ready') return;
    const lock = this.meta.lock;
    if (options.allowExpiredLease && lock && lock.leaseUntil < now && (!lock.journal || this.journalUnrecoverable)) return;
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
    const unchanged = canonicalJson(stripVolatile(this.stateItem(current))) === canonicalJson(stripVolatile(original));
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
    for (const ms of this.states.values()) next.set(bracketKeys.matchState(this.tournamentId, this.scope, ms.bracketMatchId).SK, this.stateItem(ms));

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

  /** The MatchState item to write. The plan claim is not part of the record, so the put keeps the loaded one. */
  private stateItem(ms: MatchStateRecord): Item {
    const item = toMatchStateItem(ms);
    const claim = this.originals.get(bracketKeys.matchState(this.tournamentId, this.scope, ms.bracketMatchId).SK)?.[PLAN_CLAIM_ATTRIBUTE];
    return claim === undefined ? item : { ...item, [PLAN_CLAIM_ATTRIBUTE]: claim };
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
    await this.dropRevisionsOfDeleted();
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
    // Nothing destructive has been written before the journal is armed; from the first batch on, a flush that dies
    // is rolled back from the journal once its lease expires (recoverExpiredJournal).
    const journal = await this.writeJournal(writes, lock, options.now);
    await this.table.batchWrite(writes.map((w) => (w.kind === 'put' ? { put: w.item } : { delete: w.key })));
    await finalize.commit();
    await this.dropJournal(journal);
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
      ...(this.nextUsedStages ? { usedStages: this.nextUsedStages } : {}),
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
    if (this.nextUsedStages) {
      names['#used'] = 'usedStages';
      values[':used'] = this.nextUsedStages;
      sets.push('#used = :used');
    }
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
    const lock: ScopeLock = { opId: options.opId, leaseUntil, journal: { opId: options.opId, armed: false, chunks: 0, prev: this.headerSnapshot() } };
    const busy = (): ApiError => errors.conflict('BRACKET_BUSY', 'The bracket is being generated or deleted; retry shortly.');
    const tx = transaction(this.table);
    if (!this.meta) {
      tx.put(this.metaItem(options, 0, { state: 'generating', lock }), { condition: 'attribute_not_exists(PK)' }, busy);
    } else {
      // An expired lease is taken over only when it carries no journal (a journaled one is rolled back first), or
      // when loadForWrite found its journal unrecoverable (the takeover generation and deletion always allowed).
      const abandoned = this.journalUnrecoverable && this.meta.lock ? this.meta.lock.opId : null;
      const takeover = abandoned === null ? 'attribute_not_exists(#lock.#journal)' : '(attribute_not_exists(#lock.#journal) OR #lock.#op = :abandoned)';
      tx.update(
        bracketKeys.meta(this.tournamentId, this.scope),
        'SET #lock = :lock, #state = :generating',
        {
          condition: `#ver = :expectedVer AND (attribute_not_exists(#lock) OR (#lock.#lu < :now AND ${takeover}))`,
          names: { '#lock': 'lock', '#state': 'state', '#ver': 'ver', '#lu': 'leaseUntil', '#journal': 'journal', ...(abandoned === null ? {} : { '#op': 'opId' }) },
          values: { ':lock': lock, ':generating': 'generating', ':expectedVer': this.version, ':now': options.now, ...(abandoned === null ? {} : { ':abandoned': abandoned }) },
        },
        busy,
      );
    }
    for (const check of checks) tx.raw(check.item, check.onConditionFailed);
    await tx.commit();
    return { opId: lock.opId, leaseUntil };
  }

  /**
   * Decision 9 of spec 04: a deleted match takes its result revisions with it (same flush and journal). Only matches
   * that had a revision are queried, one Query each on their `RESULT#<m>#` prefix.
   */
  private async dropRevisionsOfDeleted(): Promise<void> {
    const deleted = [...this.originals.values()].filter(
      (item) => item.type === 'MatchState' && typeof item.resultRevision === 'number' && !this.states.has(String(item.bracketMatchId)),
    );
    const partition = keys.tournamentPartition(this.tournamentId);
    await Promise.all(
      deleted.map(async (item) => {
        const revisions = await this.table.queryAll({
          KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
          ExpressionAttributeValues: { ':pk': partition, ':prefix': keys.resultRevisionPrefix(String(item.apiMatchId)) },
          ConsistentRead: true,
        });
        for (const r of revisions) this.deleteExtra({ PK: partition, SK: r.SK as string });
      }),
    );
  }

  /** The header before this session's lease: a release or a recovery of its flush puts exactly this back. */
  private headerSnapshot(): ScopeHeaderSnapshot {
    if (!this.meta) return { existed: false };
    return { existed: true, state: this.meta.state, ...(this.meta.lock ? { lock: this.meta.lock } : {}) };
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
    await this.unfence(fenced, lock.opId);
    await this.restoreHeader(this.headerSnapshot(), lock.opId);
    const unexpected = failures.find((err) => !isConditionalCheckFailed(err));
    if (unexpected) throw unexpected;
    throw new TransactionConflictError(-1, ['MatchStateChanged']);
  }

  /** Removes this operation's fences; returns the failures other than "the fence is no longer ours". */
  private async unfence(keys: readonly TableKey[], opId: string): Promise<unknown[]> {
    const results = await Promise.allSettled(
      keys.map((key) =>
        this.table.update({
          Key: { ...key },
          UpdateExpression: 'REMOVE #fence',
          ConditionExpression: '#fence.#op = :op',
          ExpressionAttributeNames: { '#fence': BULK_LEASE_ATTRIBUTE, '#op': 'opId' },
          ExpressionAttributeValues: { ':op': opId },
        }),
      ),
    );
    return results.flatMap((r) => (r.status === 'rejected' && !isConditionalCheckFailed(r.reason) ? [r.reason as unknown] : []));
  }

  private fenceTargets(writes: readonly PlannedWrite[]): TableKey[] {
    return writes.flatMap((w) => {
      const key = keyOf(w);
      return w.expectedVer !== null && this.isMatchStateKey(key) ? [key] : [];
    });
  }

  private isMatchStateKey(key: TableKey): boolean {
    return key.SK.startsWith(`${bracketKeys.scopePrefix(this.scope)}MS#`);
  }

  /**
   * Puts the scope header back as `prev` describes it (deletes it when the flush created it), IF `owner` still holds
   * the lease. `ver`, `nextId` and the timestamps were never changed by the lease, so they stay the pre-flush ones.
   */
  private async restoreHeader(prev: ScopeHeaderSnapshot, owner: string): Promise<void> {
    const key = { ...bracketKeys.meta(this.tournamentId, this.scope) };
    if (!prev.existed) {
      await this.table.delete({ Key: key, ConditionExpression: '#lock.#op = :op', ExpressionAttributeNames: { '#lock': 'lock', '#op': 'opId' }, ExpressionAttributeValues: { ':op': owner } });
      return;
    }
    await this.table.update({
      Key: key,
      UpdateExpression: prev.lock ? 'SET #state = :state, #lock = :previous' : 'SET #state = :state REMOVE #lock',
      ConditionExpression: '#lock.#op = :op',
      ExpressionAttributeNames: { '#lock': 'lock', '#op': 'opId', '#state': 'state' },
      ExpressionAttributeValues: { ':state': prev.state ?? 'ready', ':op': owner, ...(prev.lock ? { ':previous': prev.lock } : {}) },
    });
  }

  // ------------------------------------------------------------------ undo journal (B-03)

  private isScopeKey(key: TableKey): boolean {
    return key.PK === keys.bracketPartition(this.tournamentId) && key.SK.startsWith(bracketKeys.scopePrefix(this.scope));
  }

  /** The current item of every key: scope keys from this session's load, the others (MatchRef) by a strong BatchGet. */
  private async currentItems(keyList: readonly TableKey[]): Promise<(key: TableKey) => Item | null> {
    const outside = keyList.filter((key) => !this.isScopeKey(key));
    const loaded = outside.length > 0 ? await this.table.batchGet(outside, { consistent: true }) : [];
    const byKey = new Map(loaded.map((item) => [`${item.PK as string}|${item.SK as string}`, item]));
    return (key) => (this.isScopeKey(key) ? (this.originals.get(key.SK) ?? null) : (byKey.get(`${key.PK}|${key.SK}`) ?? null));
  }

  /**
   * Writes the journal chunks, then arms the lease's journal marker. Scope keys were loaded under the version the
   * lease is conditioned on and the MatchStates are fenced at their loaded version, so `before` is what is in the
   * table; MatchRefs are only written by this scope's flushes. On a failure nothing destructive was written yet:
   * the fences and the lease are given back (best effort; an unarmed journal is also released by a recovery).
   */
  private async writeJournal(writes: readonly PlannedWrite[], lock: BulkLease, now: string): Promise<TableKey[]> {
    let chunkKeys: TableKey[] = [];
    try {
      const current = await this.currentItems(writes.map(keyOf));
      const entries = writes.map((w): JournalEntry => ({ key: keyOf(w), before: current(keyOf(w)), after: w.kind === 'put' ? fingerprint(w.item) : null }));
      const chunks = this.journalChunks(entries, lock.opId, now);
      chunkKeys = chunks.map(keyOfItem);
      await this.table.batchWrite(chunks.map((item) => ({ put: item })));
      try {
        await this.table.update({
          Key: { ...bracketKeys.meta(this.tournamentId, this.scope) },
          UpdateExpression: 'SET #lock.#journal.#armed = :armed, #lock.#journal.#chunks = :chunks',
          ConditionExpression: '#lock.#op = :op',
          ExpressionAttributeNames: { '#lock': 'lock', '#journal': 'journal', '#armed': 'armed', '#chunks': 'chunks', '#op': 'opId' },
          ExpressionAttributeValues: { ':armed': true, ':chunks': chunks.length, ':op': lock.opId },
        });
      } catch (err) {
        if (isConditionalCheckFailed(err)) throw errors.conflict('BRACKET_BUSY', 'Another operation took over the bracket lease.');
        throw err;
      }
      return chunkKeys;
    } catch (err) {
      try {
        await this.unfence(this.fenceTargets(writes), lock.opId);
        await this.restoreHeader(this.headerSnapshot(), lock.opId);
      } catch (releaseErr) {
        console.error('Error releasing a bulk bracket lease after a journal failure:', { scope: this.scope, opId: lock.opId, err: releaseErr });
      }
      await this.dropJournal(chunkKeys);
      throw err;
    }
  }

  private journalChunks(entries: readonly JournalEntry[], opId: string, now: string): Item[] {
    const chunks: string[][] = [];
    let current: string[] = [];
    let size = 0;
    for (const entry of entries) {
      const text = JSON.stringify(entry);
      const bytes = Buffer.byteLength(text);
      if (bytes > JOURNAL_CHUNK_BYTES) throw new Error(`Bracket journal entry ${entry.key.SK} is larger than ${JOURNAL_CHUNK_BYTES} bytes`);
      if (current.length > 0 && size + bytes + 1 > JOURNAL_CHUNK_BYTES) {
        chunks.push(current);
        current = [];
        size = 0;
      }
      current.push(text);
      size += bytes + 1;
    }
    if (current.length > 0) chunks.push(current);
    const expiresAt = Math.floor(Date.parse(now) / 1000) + JOURNAL_TTL_SECONDS;
    return chunks.map((parts, seq) => ({
      ...bracketKeys.journal(this.tournamentId, this.scope, opId, seq),
      type: 'BracketJournal',
      scope: this.scope,
      opId,
      seq,
      entries: `[${parts.join(',')}]`,
      createdAt: now,
      [TTL_ATTRIBUTE]: expiresAt,
    }));
  }

  /** Best effort: a chunk left behind is never read again (its opId is gone from the header) and expires by TTL. */
  private async dropJournal(chunkKeys: readonly TableKey[]): Promise<void> {
    if (chunkKeys.length === 0) return;
    try {
      await this.table.batchWrite(chunkKeys.map((key) => ({ delete: key })));
    } catch (err) {
      console.error('Error deleting bracket journal chunks (left to TTL):', { scope: this.scope, chunks: chunkKeys.length, err });
    }
  }

  /**
   * Rolls back a bulk flush that died: runs only when the scope is not ready AND its lease has expired AND the lease
   * carries a journal (a live lease, or an expired one without a journal, is left alone).
   *
   * - Unarmed journal: the flush died before its first destructive batch, so only its fences are removed.
   * - Armed journal: every key is classified against its current item: untouched original (possibly fenced),
   *   exactly the item the flush put, or the absence the flush left. Anything else (a direct writer moved a match
   *   after the fence expired) makes the journal unrecoverable: nothing is written and BRACKET_BUSY stays.
   *
   * The lease is first claimed (IF lock.opId is still the expired owner), so two recoverers never interleave; every
   * restore write is conditioned on the state it was classified from, and an already restored key classifies as
   * "unchanged", so dying part way and recovering again converges on the same pre-flush state. The header goes back
   * to its pre-flush state and version IF the claim is still ours. Throws TransactionConflictError on a lost race.
   */
  async recoverExpiredJournal(now: string): Promise<RecoveryOutcome> {
    const lock = this.meta?.lock;
    const journal = lock?.journal;
    if (!this.meta || this.meta.state === 'ready' || !lock || !journal || lock.leaseUntil >= now) return 'none';
    const partition = keys.bracketPartition(this.tournamentId);
    const chunks = await this.table.queryAll({
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
      ExpressionAttributeValues: { ':pk': partition, ':prefix': bracketKeys.journalPrefix(this.scope, journal.opId) },
      ConsistentRead: true,
    });
    const steps: RestoreStep[] = [];
    if (journal.armed) {
      if (chunks.length !== journal.chunks) {
        console.error('Bracket journal incomplete; the scope stays busy:', { scope: this.scope, opId: journal.opId, expected: journal.chunks, found: chunks.length });
        return 'unrecoverable';
      }
      const entries = chunks.sort((a, b) => (a.seq as number) - (b.seq as number)).flatMap((chunk) => JSON.parse(chunk.entries as string) as JournalEntry[]);
      const current = await this.currentItems(entries.map((e) => e.key));
      const conflicts: string[] = [];
      for (const entry of entries) {
        const step = restoreStep(entry, current(entry.key), journal.opId);
        if (step === null) conflicts.push(entry.key.SK);
        else if (step !== 'unchanged') steps.push(step);
      }
      if (conflicts.length > 0) {
        console.error('Bracket journal does not match the table; the scope stays busy:', { scope: this.scope, opId: journal.opId, conflicts: conflicts.slice(0, 20) });
        return 'unrecoverable';
      }
    }

    const owner = randomUUID();
    await this.claimForRecovery(lock, owner, now);
    try {
      if (journal.armed) {
        for (let i = 0; i < steps.length; i += RESTORE_CONCURRENCY) await Promise.all(steps.slice(i, i + RESTORE_CONCURRENCY).map((step) => this.applyRestore(step)));
      } else {
        const fenced = [...this.originals.values()].filter((item) => item.type === 'MatchState' && fenceOf(item)?.opId === journal.opId).map(keyOfItem);
        const failures = await this.unfence(fenced, journal.opId);
        if (failures.length > 0) throw failures[0];
      }
      await this.restoreHeader(journal.prev, owner);
    } catch (err) {
      // Give the claim back expired, so the retry classifies again at once instead of waiting out a lease.
      await this.table
        .update({
          Key: { ...bracketKeys.meta(this.tournamentId, this.scope) },
          UpdateExpression: 'SET #lock = :lock',
          ConditionExpression: '#lock.#op = :owner',
          ExpressionAttributeNames: { '#lock': 'lock', '#op': 'opId' },
          ExpressionAttributeValues: { ':lock': lock, ':owner': owner },
        })
        .catch((releaseErr: unknown) => console.error('Error giving back a bracket recovery claim:', { scope: this.scope, err: releaseErr }));
      if (isConditionalCheckFailed(err)) throw new TransactionConflictError(-1, ['JournalRestoreConflict']);
      throw err;
    }
    await this.dropJournal(chunks.map(keyOfItem));
    return 'recovered';
  }

  private async claimForRecovery(lock: ScopeLock, owner: string, now: string): Promise<void> {
    const leaseUntil = new Date(Date.parse(now) + LEASE_SECONDS * 1000).toISOString();
    try {
      await this.table.update({
        Key: { ...bracketKeys.meta(this.tournamentId, this.scope) },
        UpdateExpression: 'SET #lock = :claim',
        ConditionExpression: '#lock.#op = :seen AND #lock.#lu < :now AND attribute_exists(#lock.#journal)',
        ExpressionAttributeNames: { '#lock': 'lock', '#op': 'opId', '#lu': 'leaseUntil', '#journal': 'journal' },
        ExpressionAttributeValues: { ':claim': { opId: owner, leaseUntil, journal: lock.journal }, ':seen': lock.opId, ':now': now },
      });
    } catch (err) {
      if (isConditionalCheckFailed(err)) throw new TransactionConflictError(-1, ['JournalRecoveryClaimed']);
      throw err;
    }
  }

  private async applyRestore(step: RestoreStep): Promise<void> {
    const condition = { ConditionExpression: step.guard.condition, ExpressionAttributeNames: step.guard.names, ExpressionAttributeValues: step.guard.values };
    if (step.kind === 'put') await this.table.put({ Item: step.item, ...condition });
    else await this.table.delete({ Key: { ...step.key }, ...condition });
  }
}

const keyOf = (write: PlannedWrite): TableKey => (write.kind === 'put' ? { PK: write.item.PK as string, SK: write.item.SK as string } : write.key);

const keyOfItem = (item: Item): TableKey => ({ PK: item.PK as string, SK: item.SK as string });

const fenceOf = (item: Item): BulkLease | undefined => item[BULK_LEASE_ATTRIBUTE] as BulkLease | undefined;

const withoutFence = (item: Item): Item => {
  const { [BULK_LEASE_ATTRIBUTE]: _fence, ...rest } = item;
  return rest;
};

/** What the journal records of an item the flush puts: compared on recovery, never stored in full. */
const fingerprint = (item: Item): string => createHash('sha256').update(canonicalJson(withoutFence(item))).digest('base64url');

/** A restore write may land only on the exact item it was classified from. */
const guardFor = (current: Item | null): Guard => {
  if (!current) return { condition: 'attribute_not_exists(PK)' };
  if (typeof current.ver === 'number') return { condition: '#ver = :ver', names: { '#ver': 'ver' }, values: { ':ver': current.ver } };
  return { condition: 'attribute_exists(PK)' };
};

/**
 * How one journaled key goes back to its original: a conditioned write, 'unchanged' (it already is the original),
 * or null when its current item is neither the original (the flush's own fence allowed), nor exactly what the flush
 * put, nor the absence the flush's delete left.
 */
export const restoreStep = (entry: JournalEntry, current: Item | null, journalOpId: string): RestoreStep | 'unchanged' | null => {
  const { before, after } = entry;
  if (!current) {
    if (!before) return 'unchanged';
    return after === null ? { kind: 'put', item: before, guard: guardFor(null) } : null;
  }
  const fence = fenceOf(current);
  if (before && canonicalJson(withoutFence(current)) === canonicalJson(withoutFence(before))) {
    const originalFence = fenceOf(before);
    const ours = fence === undefined || fence.opId === journalOpId || (originalFence !== undefined && canonicalJson(fence) === canonicalJson(originalFence));
    if (!ours) return null;
    return canonicalJson(current) === canonicalJson(before) ? 'unchanged' : { kind: 'put', item: before, guard: guardFor(current) };
  }
  if (after !== null && fence === undefined && fingerprint(current) === after) {
    return before ? { kind: 'put', item: before, guard: guardFor(current) } : { kind: 'delete', key: entry.key, guard: guardFor(current) };
  }
  return null;
};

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
