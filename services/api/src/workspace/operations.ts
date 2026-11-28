// OP#id/META records for work answered with 202 (registration imports from an upload, merges). Steps run inline in
// this build (local-first; the Lambda can move them to a queue without changing the contract).
import type { Schema } from '@courtmastr/api-types';
import type { RequestContext } from '../context';
import { keys } from '../data/keys';
import { transaction, type Transaction } from '../data/transaction';
import { withoutKeys } from './common';

export type OperationType = Schema<'Operation'>['type'];

export interface OperationRecord {
  readonly id: string;
  readonly type: OperationType;
  readonly status: Schema<'OperationStatus'>;
  readonly tournamentId?: string | null;
  readonly resourceUrl?: string | null;
  readonly progress?: { done: number; total: number };
  readonly error?: Schema<'Problem'> | null;
  /** The internal result (import counts, merge summary); not part of the Operation view. */
  readonly result?: Record<string, unknown>;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export const operationToApi = (op: OperationRecord): Schema<'Operation'> => ({
  id: op.id,
  type: op.type,
  status: op.status,
  tournamentId: op.tournamentId ?? null,
  resourceUrl: op.resourceUrl ?? null,
  ...(op.progress ? { progress: op.progress } : {}),
  error: op.error ?? null,
  createdAt: op.createdAt,
  updatedAt: op.updatedAt,
});

export const getOperation = async (ctx: RequestContext, operationId: string): Promise<OperationRecord | null> => {
  const item = await ctx.deps.table.get(keys.operation(operationId), { consistent: true });
  return item ? readOperation(item) : null;
};

/** A new pending operation record (written with putOperation or saveOperation). */
export const newOperation = (ctx: RequestContext, input: { type: OperationType; tournamentId?: string | null; resourceUrl?: string | null; createdBy: string }): OperationRecord => {
  const now = ctx.now.toISOString();
  return { id: ctx.deps.ids.next(), status: 'pending', ...input, createdAt: now, updatedAt: now };
};

const itemOf = (op: OperationRecord): Record<string, unknown> => {
  const { type, ...rest } = op;
  return Object.fromEntries(Object.entries({ ...keys.operation(op.id), type: 'Operation', operationType: type, ...rest }).filter(([, v]) => v !== undefined));
};

export const putOperation = (tx: Transaction, op: OperationRecord): void => {
  tx.put(itemOf(op), { condition: 'attribute_not_exists(PK)' });
};

export const saveOperation = async (ctx: RequestContext, op: OperationRecord): Promise<OperationRecord> => {
  const next = { ...op, updatedAt: ctx.now.toISOString() };
  await transaction(ctx.deps.table).put(itemOf(next)).commit();
  return next;
};

export const readOperation = (item: Record<string, unknown>): OperationRecord => {
  const { operationType, ...rest } = withoutKeys(item);
  return { ...rest, type: operationType } as unknown as OperationRecord;
};
