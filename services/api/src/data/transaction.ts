// TransactWriteItems helper. Each item can name the error to raise when its own condition fails, so a cancelled
// transaction maps to the precise client error (slug taken, version conflict, last organizer, idempotent replay ...).
import type { TableKey } from './keys';
import { isTransactionCanceled, type Item, type Table, type TransactItem } from './table';

type Names = Record<string, string>;
type Values = Record<string, unknown>;

export interface ConditionParts {
  readonly condition?: string;
  readonly names?: Names;
  readonly values?: Values;
}

/** Raised by commit() when DynamoDB cancels the transaction; `failedIndex` is the first item whose condition failed. */
export class TransactionConflictError extends Error {
  constructor(
    readonly failedIndex: number,
    readonly reasons: readonly string[],
  ) {
    super(`Transaction cancelled: ${reasons.join(', ')}`);
    this.name = 'TransactionConflictError';
  }
}

/** Raised when an item would push a transaction past DynamoDB's 100-item limit (callers may fall back to bulk mode). */
export class TransactionTooLargeError extends Error {
  constructor() {
    super('A transaction holds at most 100 items');
    this.name = 'TransactionTooLargeError';
  }
}

type OnFail = () => Error;

interface ExpressionFields {
  ConditionExpression?: string;
  ExpressionAttributeNames?: Names;
  ExpressionAttributeValues?: Values;
}

const expressionFields = (parts: ConditionParts): ExpressionFields => {
  const out: ExpressionFields = {};
  if (parts.condition) out.ConditionExpression = parts.condition;
  if (parts.names && Object.keys(parts.names).length > 0) out.ExpressionAttributeNames = parts.names;
  if (parts.values && Object.keys(parts.values).length > 0) out.ExpressionAttributeValues = parts.values;
  return out;
};

export class Transaction {
  private readonly items: TransactItem[] = [];
  private readonly onFail: (OnFail | undefined)[] = [];
  private readonly onConflict: (OnFail | undefined)[] = [];

  constructor(private readonly table: Table) {}

  get size(): number {
    return this.items.length;
  }

  /**
   * `onTransactionConflict` names the error when DynamoDB cancels because another transaction touched this item at the
   * same moment (TransactionConflict): for a versioned item that is the same stale write as a failed condition.
   */
  put(item: Item, parts: ConditionParts = {}, onConditionFailed?: OnFail, onTransactionConflict?: OnFail): this {
    return this.push({ Put: { TableName: this.table.name, Item: item, ...expressionFields(parts) } }, onConditionFailed, onTransactionConflict);
  }

  update(key: TableKey, update: string, parts: ConditionParts = {}, onConditionFailed?: OnFail): this {
    return this.push({ Update: { TableName: this.table.name, Key: { ...key }, UpdateExpression: update, ...expressionFields(parts) } }, onConditionFailed);
  }

  delete(key: TableKey, parts: ConditionParts = {}, onConditionFailed?: OnFail): this {
    return this.push({ Delete: { TableName: this.table.name, Key: { ...key }, ...expressionFields(parts) } }, onConditionFailed);
  }

  conditionCheck(key: TableKey, parts: ConditionParts & { condition: string }, onConditionFailed?: OnFail): this {
    return this.push(
      { ConditionCheck: { TableName: this.table.name, Key: { ...key }, ...expressionFields(parts), ConditionExpression: parts.condition } },
      onConditionFailed,
    );
  }

  /** Adds a pre-built item (e.g. the idempotency record from the middleware). */
  raw(item: TransactItem, onConditionFailed?: OnFail): this {
    return this.push(item, onConditionFailed);
  }

  /**
   * The conditions of this transaction's items as ConditionChecks (with only the names and values the condition
   * uses), so a non-atomic flush can verify them up front before it writes anything (bracket bulk mode).
   */
  conditionChecks(): { item: TransactItem; onConditionFailed?: OnFail }[] {
    const out: { item: TransactItem; onConditionFailed?: OnFail }[] = [];
    this.items.forEach((entry, index) => {
      const op = entry.Put ?? entry.Update ?? entry.Delete ?? entry.ConditionCheck;
      if (!op?.ConditionExpression) return;
      const source = entry.Put ? entry.Put.Item : (entry.Update ?? entry.Delete ?? entry.ConditionCheck)?.Key;
      const key: TableKey = { PK: source?.PK as string, SK: source?.SK as string };
      const used = new Set(op.ConditionExpression.match(/[#:][A-Za-z0-9_]+/g) ?? []);
      const pick = <V>(source: Record<string, V> | undefined): Record<string, V> => Object.fromEntries(Object.entries(source ?? {}).filter(([name]) => used.has(name)));
      out.push({
        item: {
          ConditionCheck: {
            TableName: this.table.name,
            Key: { ...key },
            ...expressionFields({ condition: op.ConditionExpression, names: pick(op.ExpressionAttributeNames), values: pick(op.ExpressionAttributeValues) }),
            ConditionExpression: op.ConditionExpression,
          },
        },
        onConditionFailed: this.onFail[index],
      });
    });
    return out;
  }

  private push(item: TransactItem, onFail?: OnFail, onConflict?: OnFail): this {
    if (this.items.length >= 100) throw new TransactionTooLargeError();
    this.items.push(item);
    this.onFail.push(onFail);
    this.onConflict.push(onConflict);
    return this;
  }

  /** Commits all items atomically. A cancelled transaction raises the failing item's mapped error (condition, then conflict), or TransactionConflictError. */
  async commit(): Promise<void> {
    if (this.items.length === 0) return;
    try {
      await this.table.transactWrite(this.items);
    } catch (err) {
      if (!isTransactionCanceled(err)) throw err;
      const reasons = (err.CancellationReasons ?? []).map((r) => r.Code ?? 'None');
      const failedIndex = reasons.findIndex((code) => code === 'ConditionalCheckFailed');
      const mapped = failedIndex >= 0 ? this.onFail[failedIndex] : undefined;
      if (mapped) throw mapped();
      const conflicted = failedIndex >= 0 ? undefined : reasons.map((code, i) => (code === 'TransactionConflict' ? this.onConflict[i] : undefined)).find(Boolean);
      if (conflicted) throw conflicted();
      throw new TransactionConflictError(failedIndex, reasons);
    }
  }
}

export const transaction = (table: Table): Transaction => new Transaction(table);
