// Loader (DDB 10.2 step 7): conditional puts (`attribute_not_exists(PK)`), so a rerun or a resumed run never
// overwrites. An existing item that equals the one we would write counts as unchanged; one that differs is a
// conflict and is reported, never overwritten (a conflict on a rehearsal table means it was not empty, or a write
// happened since). Progress is checkpointed by item index so an interrupted load resumes where it stopped.
import { isConditionalCheckFailed, Table, type Item } from '@courtmastr/services-api';
import { readFile, writeFile } from 'node:fs/promises';

export interface LoadSummary {
  readonly total: number;
  readonly written: number;
  readonly unchanged: number;
  readonly conflicts: { readonly key: string; readonly fields: readonly string[] }[];
  readonly failed: { readonly key: string; readonly error: string }[];
  readonly resumedFrom: number;
  readonly dryRun: boolean;
}

export interface LoadOptions {
  readonly execute: boolean;
  readonly concurrency?: number;
  /** Index of the first item to write (from the checkpoint). */
  readonly startAt?: number;
  /** Called after each completed chunk with the index of the next unwritten item. */
  readonly onCheckpoint?: (next: number) => Promise<void>;
  readonly chunkSize?: number;
}

const stable = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(stable);
  if (value instanceof Set) return [...value].map(stable).sort();
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, stable(v)]));
  return value;
};

/** Attribute names whose values differ (deep, key-order independent). */
export const diffItems = (a: Item, b: Item): string[] => {
  const names = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...names].filter((n) => JSON.stringify(stable(a[n])) !== JSON.stringify(stable(b[n]))).sort();
};

const keyOf = (item: Item): string => `${String(item.PK)}|${String(item.SK)}`;

export const loadItems = async (table: Table, items: readonly Item[], options: LoadOptions): Promise<LoadSummary> => {
  const startAt = options.startAt ?? 0;
  const summary = { written: 0, unchanged: 0, conflicts: [] as { key: string; fields: string[] }[], failed: [] as { key: string; error: string }[] };
  if (!options.execute) return { total: items.length, ...summary, resumedFrom: startAt, dryRun: true };
  const concurrency = Math.max(1, options.concurrency ?? 16);
  const chunkSize = Math.max(concurrency, options.chunkSize ?? 500);

  const writeOne = async (item: Item): Promise<void> => {
    const key = keyOf(item);
    try {
      await table.put({ Item: item, ConditionExpression: 'attribute_not_exists(PK)' });
      summary.written += 1;
    } catch (err) {
      if (!isConditionalCheckFailed(err)) {
        summary.failed.push({ key, error: err instanceof Error ? err.message : String(err) });
        return;
      }
      const existing = await table.get({ PK: String(item.PK), SK: String(item.SK) }, { consistent: true });
      const fields = existing ? diffItems(existing, item) : ['<vanished>'];
      if (fields.length === 0) summary.unchanged += 1;
      else summary.conflicts.push({ key, fields });
    }
  };

  for (let start = startAt; start < items.length; start += chunkSize) {
    const chunk = items.slice(start, start + chunkSize);
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(concurrency, chunk.length) }, async () => {
        while (next < chunk.length) {
          const item = chunk[next];
          next += 1;
          await writeOne(item);
        }
      }),
    );
    // A failed item keeps the checkpoint where it is: the resumed run retries the whole chunk (puts are conditional).
    if (summary.failed.length === 0) await options.onCheckpoint?.(Math.min(start + chunkSize, items.length));
    else break;
  }
  return { total: items.length, ...summary, resumedFrom: startAt, dryRun: false };
};

export interface Checkpoint {
  readonly itemsFile: string;
  readonly itemCount: number;
  readonly next: number;
  readonly updatedAt: string;
}

/** Reads a checkpoint; one written for a different items file or count is ignored (start from 0). */
export const readCheckpoint = async (file: string, itemsFile: string, itemCount: number): Promise<number> => {
  try {
    const cp = JSON.parse(await readFile(file, 'utf8')) as Checkpoint;
    return cp.itemsFile === itemsFile && cp.itemCount === itemCount ? cp.next : 0;
  } catch (err) {
    if ((err as { code?: string }).code === 'ENOENT') return 0;
    throw err;
  }
};

export const writeCheckpoint = async (file: string, itemsFile: string, itemCount: number, next: number): Promise<void> => {
  const cp: Checkpoint = { itemsFile, itemCount, next, updatedAt: new Date().toISOString() };
  await writeFile(file, `${JSON.stringify(cp)}\n`);
};

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', 'dynamodb-local', 'ddb-local']);

/**
 * `load --execute` writes only where the operator said it would: an --endpoint must be DynamoDB Local, and a real table
 * must belong to the environment named by --env staging or --confirm-env <name> (`courtmastr-<name>`, or a throwaway
 * `courtmastr-<name>-<suffix>` such as the shadow tables). Production therefore needs `--confirm-env prod` spelled out.
 */
export const assertLoadTarget = (tableName: string, flags: { endpoint?: string; env?: string; confirmEnv?: string }): void => {
  if (flags.endpoint) {
    const host = new URL(flags.endpoint).hostname;
    if (!LOCAL_HOSTS.has(host)) throw new Error(`load --execute refused: --endpoint must be DynamoDB Local, not ${host}`);
    return;
  }
  const wanted = (flags.confirmEnv ?? (flags.env === 'staging' ? 'staging' : undefined))?.toLowerCase();
  if (!wanted) throw new Error('load --execute on a real table needs --env staging, or --confirm-env <name> for another environment');
  if (flags.env && flags.confirmEnv && flags.env !== flags.confirmEnv) throw new Error('--env and --confirm-env disagree');
  const table = tableName.trim().toLowerCase();
  if (table !== `courtmastr-${wanted}` && !table.startsWith(`courtmastr-${wanted}-`)) throw new Error(`load --execute refused: the table "${tableName}" is not courtmastr-${wanted}`);
};
