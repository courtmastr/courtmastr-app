// In-process DynamoDB stand-in with the DocumentClient `send(command)` surface.
//
// Why: DynamoDB Local (Docker or the AWS tarball) is not always available (CI sandboxes, restricted networks).
// This fake implements exactly the subset the CourtMastr API emits and mirrors DynamoDB's documented behavior for it:
// conditional writes, update expressions, Query on the table and on GSIs (sparse, with projections), pagination,
// TransactWriteItems (all-or-nothing, CancellationReasons, one operation per item), BatchGetItem and BatchWriteItem.
// It also rejects unused ExpressionAttributeNames/Values like the real service, so code that passes here
// should pass against DynamoDB Local. Anything unsupported throws ValidationException.
//
// Streams: every table has a change feed (NEW_AND_OLD_IMAGES, see streams.ts) that the local stream pump replays.
//
// Not modeled: TTL deletion (items stay until overwritten, which is the worst case the API must already handle),
// capacity, throttling, Scan filters, parallel queries, ProjectionExpression on reads, item collections metrics.
import {
  CreateTableCommand,
  DeleteTableCommand,
  DescribeTableCommand,
  ResourceNotFoundException,
  type CreateTableCommandInput,
  type KeySchemaElement,
  type Projection,
} from '@aws-sdk/client-dynamodb';
import {
  BatchGetCommand,
  BatchWriteCommand,
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteCommand,
  UpdateCommand,
  type TransactWriteCommandInput,
} from '@aws-sdk/lib-dynamodb';
import { FakeDynamoError, validationError } from './errors';
import { ChangeFeed } from './streams';
import {
  applyUpdate,
  compareValues,
  conditionPaths,
  evaluateCondition,
  findEquality,
  isMissing,
  parseCondition,
  parseUpdate,
  type ExpressionContext,
  type Item,
} from './expressions';

export type SupportedCommand =
  | GetCommand
  | PutCommand
  | UpdateCommand
  | DeleteCommand
  | QueryCommand
  | ScanCommand
  | TransactWriteCommand
  | BatchGetCommand
  | BatchWriteCommand
  | CreateTableCommand
  | DescribeTableCommand
  | DeleteTableCommand;

interface IndexDef {
  readonly name: string;
  readonly hash: string;
  readonly range?: string;
  readonly projection: Projection;
}

interface TableState {
  readonly name: string;
  readonly hash: string;
  readonly range?: string;
  readonly indexes: Map<string, IndexDef>;
  readonly items: Map<string, Item>;
  readonly definition: CreateTableCommandInput;
}

const MAX_ITEM_BYTES = 400 * 1024;

const keyOf = (schema: readonly KeySchemaElement[] | undefined): { hash: string; range?: string } => {
  const hash = schema?.find((k) => k.KeyType === 'HASH')?.AttributeName;
  if (!hash) throw validationError('KeySchema needs a HASH key');
  return { hash, range: schema?.find((k) => k.KeyType === 'RANGE')?.AttributeName };
};

const newContext = (names?: Record<string, string>, values?: Record<string, unknown>): ExpressionContext => ({
  names: names ?? {},
  values: values ?? {},
  usedNames: new Set(),
  usedValues: new Set(),
});

const checkAllUsed = (ctx: ExpressionContext): void => {
  const unusedNames = Object.keys(ctx.names).filter((n) => !ctx.usedNames.has(n));
  if (unusedNames.length > 0) throw validationError(`Value provided in ExpressionAttributeNames unused in expressions: keys: {${unusedNames.join(', ')}}`);
  const unusedValues = Object.keys(ctx.values).filter((v) => !ctx.usedValues.has(v));
  if (unusedValues.length > 0) throw validationError(`Value provided in ExpressionAttributeValues unused in expressions: keys: {${unusedValues.join(', ')}}`);
};

const clone = <T>(value: T): T => structuredClone(value);

export class FakeDocumentClient {
  private readonly tables = new Map<string, TableState>();
  private readonly feeds = new Map<string, ChangeFeed>();

  /** Number of commands received, by command name (handy for asserting read/write counts in tests). */
  readonly calls = new Map<string, number>();

  async send(command: SupportedCommand): Promise<unknown> {
    const name = command.constructor.name;
    this.calls.set(name, (this.calls.get(name) ?? 0) + 1);
    // Resolve on a later tick like a network call, so interleavings in concurrency tests are realistic.
    await new Promise((resolve) => setImmediate(resolve));
    if (command instanceof GetCommand) return this.get(command);
    if (command instanceof PutCommand) return this.put(command);
    if (command instanceof UpdateCommand) return this.update(command);
    if (command instanceof DeleteCommand) return this.delete(command);
    if (command instanceof QueryCommand) return this.query(command);
    if (command instanceof ScanCommand) return this.scan(command);
    if (command instanceof TransactWriteCommand) return this.transactWrite(command.input);
    if (command instanceof BatchGetCommand) return this.batchGet(command);
    if (command instanceof BatchWriteCommand) return this.batchWrite(command);
    if (command instanceof CreateTableCommand) return this.createTable(command.input);
    if (command instanceof DescribeTableCommand) return { Table: { ...this.table(command.input.TableName).definition, TableStatus: 'ACTIVE' } };
    if (command instanceof DeleteTableCommand) {
      this.table(command.input.TableName);
      this.tables.delete(command.input.TableName as string);
      this.feeds.delete(command.input.TableName as string);
      return {};
    }
    throw validationError(`FakeDocumentClient does not support ${name}`);
  }

  destroy(): void {
    this.tables.clear();
    this.feeds.clear();
  }

  /** The table's change feed (DynamoDB Streams, NEW_AND_OLD_IMAGES). Created with the table; survives until destroy(). */
  changeFeed(tableName: string): ChangeFeed {
    this.table(tableName);
    let feed = this.feeds.get(tableName);
    if (!feed) {
      feed = new ChangeFeed(tableName);
      this.feeds.set(tableName, feed);
    }
    return feed;
  }

  /** Writes (or removes) one item and appends its change to the table's feed. */
  private write(table: TableState, key: string, next: Item | undefined): void {
    const previous = table.items.get(key);
    if (next) table.items.set(key, next);
    else table.items.delete(key);
    const keyAttrs = this.keyFromItem(table, (next ?? previous) as Item);
    if (previous || next) this.changeFeed(table.name).append(keyAttrs, previous, next);
  }

  // ------------------------------------------------------------ tables

  createTable(input: CreateTableCommandInput): { TableDescription: CreateTableCommandInput } {
    const name = input.TableName;
    if (!name) throw validationError('TableName is required');
    if (this.tables.has(name)) throw new FakeDynamoError('ResourceInUseException', `Table already exists: ${name}`);
    const { hash, range } = keyOf(input.KeySchema);
    const indexes = new Map<string, IndexDef>();
    for (const gsi of input.GlobalSecondaryIndexes ?? []) {
      const key = keyOf(gsi.KeySchema);
      indexes.set(gsi.IndexName as string, { name: gsi.IndexName as string, hash: key.hash, range: key.range, projection: gsi.Projection ?? { ProjectionType: 'ALL' } });
    }
    this.tables.set(name, { name, hash, range, indexes, items: new Map(), definition: clone(input) });
    return { TableDescription: clone(input) };
  }

  private table(name: string | undefined): TableState {
    const table = name ? this.tables.get(name) : undefined;
    if (!table) throw new ResourceNotFoundException({ message: 'Requested resource not found', $metadata: {} });
    return table;
  }

  private storageKey(table: TableState, key: Record<string, unknown>): string {
    const expected = table.range ? [table.hash, table.range] : [table.hash];
    const provided = Object.keys(key);
    if (provided.length !== expected.length || !expected.every((k) => provided.includes(k))) {
      throw validationError('The provided key element does not match the schema');
    }
    for (const k of expected) {
      const v = key[k];
      if ((typeof v !== 'string' && typeof v !== 'number') || v === '') throw validationError(`One or more parameter values are not valid. Key ${k} is empty or of the wrong type`);
    }
    return JSON.stringify(expected.map((k) => key[k]));
  }

  private keyFromItem(table: TableState, item: Item): Record<string, unknown> {
    const key: Record<string, unknown> = { [table.hash]: item[table.hash] };
    if (table.range) key[table.range] = item[table.range];
    return key;
  }

  private checkItem(table: TableState, item: Item): void {
    for (const index of table.indexes.values()) {
      for (const attr of [index.hash, index.range]) {
        if (attr && attr in item && (typeof item[attr] !== 'string' || item[attr] === '')) {
          throw validationError(`One or more parameter values were invalid: Type mismatch or empty value for Index Key ${attr}`);
        }
      }
    }
    if (Buffer.byteLength(JSON.stringify(item, (_k, v) => (v instanceof Set ? [...v] : v))) > MAX_ITEM_BYTES) {
      throw validationError('Item size has exceeded the maximum allowed size');
    }
  }

  private condition(expression: string | undefined, ctx: ExpressionContext, item: Item | undefined): boolean {
    if (!expression) return true;
    return evaluateCondition(parseCondition(expression, ctx), item);
  }

  // ------------------------------------------------------------ single-item operations

  private get(command: GetCommand): { Item?: Item } {
    const { TableName, Key } = command.input;
    const table = this.table(TableName);
    if (command.input.ProjectionExpression) throw validationError('FakeDocumentClient: ProjectionExpression is not supported');
    const item = table.items.get(this.storageKey(table, Key as Record<string, unknown>));
    return item ? { Item: clone(item) } : {};
  }

  private put(command: PutCommand): { Attributes?: Item } {
    const input = command.input;
    const table = this.table(input.TableName);
    const item = input.Item as Item;
    const key = this.storageKey(table, this.keyFromItem(table, item));
    const ctx = newContext(input.ExpressionAttributeNames, input.ExpressionAttributeValues);
    const existing = table.items.get(key);
    const ok = this.condition(input.ConditionExpression, ctx, existing);
    checkAllUsed(ctx);
    if (!ok) throw new FakeDynamoError('ConditionalCheckFailedException', 'The conditional request failed');
    this.checkItem(table, item);
    this.write(table, key, clone(item));
    return input.ReturnValues === 'ALL_OLD' && existing ? { Attributes: clone(existing) } : {};
  }

  private planUpdate(input: UpdateCommand['input']): { table: TableState; key: string; next: Item; existing?: Item; ok: boolean } {
    const table = this.table(input.TableName);
    const keyAttrs = input.Key as Record<string, unknown>;
    const key = this.storageKey(table, keyAttrs);
    const ctx = newContext(input.ExpressionAttributeNames, input.ExpressionAttributeValues);
    const existing = table.items.get(key);
    const ok = this.condition(input.ConditionExpression, ctx, existing);
    if (!input.UpdateExpression) throw validationError('UpdateExpression is required');
    const node = parseUpdate(input.UpdateExpression, ctx);
    checkAllUsed(ctx);
    const keyNames = table.range ? [table.hash, table.range] : [table.hash];
    const next = ok ? applyUpdate(existing ?? { ...keyAttrs }, node, keyNames) : {};
    if (ok) this.checkItem(table, next);
    return { table, key, next, existing, ok };
  }

  private update(command: UpdateCommand): { Attributes?: Item } {
    const input = command.input;
    const plan = this.planUpdate(input);
    if (!plan.ok) throw new FakeDynamoError('ConditionalCheckFailedException', 'The conditional request failed');
    this.write(plan.table, plan.key, clone(plan.next));
    if (input.ReturnValues === 'ALL_NEW' || input.ReturnValues === 'UPDATED_NEW') return { Attributes: clone(plan.next) };
    if ((input.ReturnValues === 'ALL_OLD' || input.ReturnValues === 'UPDATED_OLD') && plan.existing) return { Attributes: clone(plan.existing) };
    return {};
  }

  private delete(command: DeleteCommand): { Attributes?: Item } {
    const input = command.input;
    const table = this.table(input.TableName);
    const key = this.storageKey(table, input.Key as Record<string, unknown>);
    const ctx = newContext(input.ExpressionAttributeNames, input.ExpressionAttributeValues);
    const existing = table.items.get(key);
    const ok = this.condition(input.ConditionExpression, ctx, existing);
    checkAllUsed(ctx);
    if (!ok) throw new FakeDynamoError('ConditionalCheckFailedException', 'The conditional request failed');
    if (existing) this.write(table, key, undefined);
    return input.ReturnValues === 'ALL_OLD' && existing ? { Attributes: clone(existing) } : {};
  }

  // ------------------------------------------------------------ query

  private query(command: QueryCommand): { Items: Item[]; Count: number; ScannedCount: number; LastEvaluatedKey?: Record<string, unknown> } {
    const input = command.input;
    const table = this.table(input.TableName);
    if (input.ProjectionExpression || input.Select === 'COUNT') throw validationError('FakeDocumentClient: ProjectionExpression/Select are not supported');
    const index = input.IndexName ? table.indexes.get(input.IndexName) : undefined;
    if (input.IndexName && !index) throw validationError(`The table does not have the specified index: ${input.IndexName}`);
    if (index && input.ConsistentRead) throw validationError('Consistent reads are not supported on global secondary indexes');
    const hash = index ? index.hash : table.hash;
    const range = index ? index.range : table.range;
    if (!input.KeyConditionExpression) throw validationError('KeyConditionExpression is required');

    const ctx = newContext(input.ExpressionAttributeNames, input.ExpressionAttributeValues);
    const keyCondition = parseCondition(input.KeyConditionExpression, ctx);
    const filter = input.FilterExpression ? parseCondition(input.FilterExpression, ctx) : undefined;
    checkAllUsed(ctx);
    for (const attr of conditionPaths(keyCondition)) {
      if (attr !== hash && attr !== range) throw validationError(`Query key condition not supported: ${attr} is not a key attribute`);
    }
    if (filter) {
      for (const attr of conditionPaths(filter)) {
        if (attr === hash || attr === range) throw validationError(`Filter Expression can only contain non-primary key attributes: ${attr}`);
      }
    }
    const partition = findEquality(keyCondition, hash);
    if (isMissing(partition)) throw validationError('Query condition missed key schema element');

    let candidates = [...table.items.values()].filter((item) => item[hash] !== undefined && (!range || item[range] !== undefined));
    candidates = candidates.filter((item) => item[hash] === partition && evaluateCondition(keyCondition, item));
    const ordering = (a: Item, b: Item): number => {
      const primary = range ? (compareValues(a[range], b[range]) ?? 0) : 0;
      if (primary !== 0 || !index) return primary;
      // Ties on an index sort key: order by the table key so pagination is deterministic.
      return compareValues(a[table.hash], b[table.hash]) || (table.range ? (compareValues(a[table.range], b[table.range]) ?? 0) : 0);
    };
    candidates.sort(ordering);
    if (input.ScanIndexForward === false) candidates.reverse();

    if (input.ExclusiveStartKey) {
      const start = input.ExclusiveStartKey as Item;
      const position = candidates.findIndex(
        (item) => item[table.hash] === start[table.hash] && (!table.range || item[table.range] === start[table.range]),
      );
      if (position === -1) {
        // The start item may have been deleted since; continue after where it would sort.
        const forward = input.ScanIndexForward !== false;
        candidates = candidates.filter((item) => {
          const cmp = ordering(item, start);
          return forward ? cmp > 0 : cmp < 0;
        });
      } else {
        candidates = candidates.slice(position + 1);
      }
    }

    const limit = input.Limit;
    const scanned = limit !== undefined ? candidates.slice(0, limit) : candidates;
    const items = filter ? scanned.filter((item) => evaluateCondition(filter, item)) : scanned;
    const projected = items.map((item) => this.project(table, index, item));
    const result: { Items: Item[]; Count: number; ScannedCount: number; LastEvaluatedKey?: Record<string, unknown> } = {
      Items: projected,
      Count: projected.length,
      ScannedCount: scanned.length,
    };
    if (limit !== undefined && candidates.length > limit) {
      const last = scanned[scanned.length - 1];
      const lastKey: Record<string, unknown> = this.keyFromItem(table, last);
      if (index) {
        lastKey[index.hash] = last[index.hash];
        if (index.range) lastKey[index.range] = last[index.range];
      }
      result.LastEvaluatedKey = clone(lastKey);
    }
    return result;
  }

  /** Full-table Scan in key order (tests use it to inspect everything that was written). No filters or segments. */
  private scan(command: ScanCommand): { Items: Item[]; Count: number; ScannedCount: number } {
    const input = command.input;
    if (input.FilterExpression || input.ProjectionExpression || input.IndexName || input.Segment !== undefined || input.ExclusiveStartKey) {
      throw validationError('FakeDocumentClient: Scan supports only a full-table scan');
    }
    const items = [...this.table(input.TableName).items.values()].map((item) => clone(item));
    return { Items: items, Count: items.length, ScannedCount: items.length };
  }

  private project(table: TableState, index: IndexDef | undefined, item: Item): Item {
    if (!index || index.projection.ProjectionType === 'ALL' || !index.projection.ProjectionType) return clone(item);
    const keep = new Set([table.hash, table.range, index.hash, index.range].filter((k): k is string => Boolean(k)));
    if (index.projection.ProjectionType === 'INCLUDE') for (const attr of index.projection.NonKeyAttributes ?? []) keep.add(attr);
    return clone(Object.fromEntries(Object.entries(item).filter(([k]) => keep.has(k))));
  }

  // ------------------------------------------------------------ transactions and batches

  private transactWrite(input: TransactWriteCommandInput): Record<string, never> {
    const items = input.TransactItems ?? [];
    if (items.length === 0 || items.length > 100) throw validationError('TransactItems must have between 1 and 100 items');
    const seen = new Set<string>();
    const reasons: { Code: string; Message?: string }[] = [];
    const writes: (() => void)[] = [];
    for (const entry of items) {
      const kinds = (['Put', 'Update', 'Delete', 'ConditionCheck'] as const).filter((k) => entry[k] !== undefined);
      if (kinds.length !== 1) throw validationError('Each TransactItem must contain exactly one operation');
      const kind = kinds[0];
      const op = entry[kind] as {
        TableName?: string;
        Key?: Record<string, unknown>;
        Item?: Item;
        ConditionExpression?: string;
        UpdateExpression?: string;
        ExpressionAttributeNames?: Record<string, string>;
        ExpressionAttributeValues?: Record<string, unknown>;
      };
      const table = this.table(op.TableName);
      const keyAttrs = kind === 'Put' ? this.keyFromItem(table, op.Item as Item) : (op.Key as Record<string, unknown>);
      const key = this.storageKey(table, keyAttrs);
      const identity = `${table.name}|${key}`;
      if (seen.has(identity)) throw validationError('Transaction request cannot include multiple operations on one item');
      seen.add(identity);
      if (kind === 'ConditionCheck' && !op.ConditionExpression) throw validationError('ConditionCheck requires a ConditionExpression');

      if (kind === 'Update') {
        const plan = this.planUpdate(op as UpdateCommand['input']);
        reasons.push(plan.ok ? { Code: 'None' } : { Code: 'ConditionalCheckFailed', Message: 'The conditional request failed' });
        writes.push(() => this.write(plan.table, plan.key, clone(plan.next)));
        continue;
      }
      const ctx = newContext(op.ExpressionAttributeNames, op.ExpressionAttributeValues);
      const existing = table.items.get(key);
      const ok = this.condition(op.ConditionExpression, ctx, existing);
      checkAllUsed(ctx);
      reasons.push(ok ? { Code: 'None' } : { Code: 'ConditionalCheckFailed', Message: 'The conditional request failed' });
      if (kind === 'Put') {
        this.checkItem(table, op.Item as Item);
        const item = clone(op.Item as Item);
        writes.push(() => this.write(table, key, item));
      } else if (kind === 'Delete') {
        writes.push(() => {
          if (table.items.has(key)) this.write(table, key, undefined);
        });
      }
    }
    if (reasons.some((r) => r.Code !== 'None')) {
      const codes = reasons.map((r) => r.Code).join(', ');
      throw new FakeDynamoError('TransactionCanceledException', `Transaction cancelled, please refer cancellation reasons for specific reasons [${codes}]`, reasons);
    }
    for (const write of writes) write();
    return {};
  }

  private batchGet(command: BatchGetCommand): { Responses: Record<string, Item[]>; UnprocessedKeys: Record<string, never> } {
    const requests = command.input.RequestItems ?? {};
    const responses: Record<string, Item[]> = {};
    let count = 0;
    for (const [tableName, request] of Object.entries(requests)) {
      const table = this.table(tableName);
      if (request.ProjectionExpression) throw validationError('FakeDocumentClient: ProjectionExpression is not supported');
      const keys = request.Keys ?? [];
      count += keys.length;
      const unique = new Set(keys.map((k) => this.storageKey(table, k as Record<string, unknown>)));
      if (unique.size !== keys.length) throw validationError('Provided list of item keys contains duplicates');
      responses[tableName] = [...unique].map((k) => table.items.get(k)).filter((item): item is Item => Boolean(item)).map(clone);
    }
    if (count === 0 || count > 100) throw validationError('Too many items requested for the BatchGetItem call');
    return { Responses: responses, UnprocessedKeys: {} };
  }

  /** BatchWriteItem: unconditional Put/Delete requests, at most 25, no two on the same item. Always fully processed. */
  private batchWrite(command: BatchWriteCommand): { UnprocessedItems: Record<string, never> } {
    const requests = command.input.RequestItems ?? {};
    const writes: (() => void)[] = [];
    const seen = new Set<string>();
    let count = 0;
    for (const [tableName, entries] of Object.entries(requests)) {
      const table = this.table(tableName);
      for (const entry of entries ?? []) {
        const put = entry.PutRequest;
        const del = entry.DeleteRequest;
        if ((put ? 1 : 0) + (del ? 1 : 0) !== 1) throw validationError('Each WriteRequest must contain exactly one of PutRequest or DeleteRequest');
        count += 1;
        const keyAttrs = put ? this.keyFromItem(table, put.Item as Item) : (del?.Key as Record<string, unknown>);
        const key = this.storageKey(table, keyAttrs);
        if (seen.has(`${table.name}|${key}`)) throw validationError('Provided list of item keys contains duplicates');
        seen.add(`${table.name}|${key}`);
        if (put) {
          this.checkItem(table, put.Item as Item);
          const item = clone(put.Item as Item);
          writes.push(() => this.write(table, key, item));
        } else {
          writes.push(() => {
            if (table.items.has(key)) this.write(table, key, undefined);
          });
        }
      }
    }
    if (count === 0 || count > 25) throw validationError('Too many items requested for the BatchWriteItem call');
    for (const write of writes) write();
    return { UnprocessedItems: {} };
  }
}

/** Creates an empty fake. Create tables with `CreateTableCommand` (or `createTable`) as against DynamoDB Local. */
export const createFakeDocumentClient = (): FakeDocumentClient => new FakeDocumentClient();
