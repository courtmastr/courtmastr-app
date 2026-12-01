// `load` and `import-files`. load writes through the DocumentClient (DynamoDB Local, the in-process fake for
// rehearsals, or a staging table); without --execute it only counts. import-files writes ImportTable parts.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createFakeDocumentClient } from '@courtmastr/ddb-local-fake';
import { connectDynamo, ensureTable, Table, type DocumentSender, type Item } from '@courtmastr/services-api';
import { flagBool, flagString, requireFlag, type ParsedArgs } from './args';
import { readAll } from '../src/snapshot';
import { importParts } from '../src/ddb-json';
import { assertLoadTarget, loadItems, readCheckpoint, writeCheckpoint, type LoadSummary } from '../src/load';
import { maskKey } from '../src/transform/common';

export const printLoadSummary = (summary: LoadSummary): void => {
  console.log(
    `${summary.dryRun ? 'DRY RUN (pass --execute to write)' : 'loaded'}: ${summary.total} items, written ${summary.written}, unchanged ${summary.unchanged}, conflicts ${summary.conflicts.length}, failed ${summary.failed.length}, resumed from ${summary.resumedFrom}`,
  );
  for (const c of summary.conflicts.slice(0, 20)) console.log(`  conflict ${maskKey(c.key)}: ${c.fields.join(', ')}`);
  for (const f of summary.failed.slice(0, 20)) console.log(`  failed ${maskKey(f.key)}: ${maskKey(f.error)}`);
};

/** Loads items into a table; `client` is the in-process fake when no endpoint is given and --fake is passed. */
export const loadInto = async (client: DocumentSender, tableName: string, items: readonly Item[], options: { execute: boolean; checkpoint?: string; itemsFile: string; create: boolean }): Promise<LoadSummary> => {
  if (options.execute && options.create) await ensureTable(client, tableName);
  const startAt = options.checkpoint ? await readCheckpoint(options.checkpoint, options.itemsFile, items.length) : 0;
  return loadItems(new Table(client, tableName), items, {
    execute: options.execute,
    startAt,
    onCheckpoint: options.checkpoint ? (next) => writeCheckpoint(options.checkpoint as string, options.itemsFile, items.length, next) : undefined,
  });
};

export const runLoad = async (args: ParsedArgs): Promise<number> => {
  const itemsFile = path.resolve(requireFlag(args, 'items'));
  const tableName = requireFlag(args, 'table');
  const endpoint = flagString(args, 'endpoint') ?? process.env.DDB_ENDPOINT;
  const execute = flagBool(args, 'execute');
  if (execute && !flagBool(args, 'fake')) assertLoadTarget(tableName, { endpoint, env: flagString(args, 'env'), confirmEnv: flagString(args, 'confirm-env') });
  const items = await readAll<Item>(itemsFile);
  const client = flagBool(args, 'fake') ? createFakeDocumentClient() : connectDynamo({ endpoint, region: flagString(args, 'region') }).client;
  const summary = await loadInto(client, tableName, items, {
    execute,
    checkpoint: flagString(args, 'checkpoint'),
    itemsFile,
    // Only local tables are created here; Terraform owns staging and production tables.
    create: Boolean(endpoint) || flagBool(args, 'fake'),
  });
  printLoadSummary(summary);
  return summary.conflicts.length > 0 || summary.failed.length > 0 ? 3 : 0;
};

export const runImportFiles = async (args: ParsedArgs): Promise<number> => {
  const items = await readAll<Item>(requireFlag(args, 'items'));
  const out = requireFlag(args, 'out');
  await mkdir(out, { recursive: true });
  const parts = importParts(items, Number(flagString(args, 'per-part', '50000')));
  await Promise.all(parts.map((body, i) => writeFile(path.join(out, `part-${String(i).padStart(5, '0')}.json.gz`), body)));
  console.log(`wrote ${parts.length} ImportTable parts (${items.length} items, DYNAMODB_JSON, GZIP) -> ${out}`);
  return 0;
};
