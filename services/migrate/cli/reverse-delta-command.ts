// `reverse-delta`: builds the rollback plan from an items file (or a table scan) and, with --execute, commits it to
// Firestore in chunks of 500. The write credential is a separate service account (env:/file: token reference).
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { ScanCommand, type ScanCommandOutput } from '@aws-sdk/lib-dynamodb';
import { connectDynamo, type Item } from '@courtmastr/services-api';
import { flagBool, flagString, requireFlag, type ParsedArgs } from './args';
import { resolveSecret } from './secrets';
import { emulatorToken, FirestoreRest } from '../src/firestore/rest';
import { readAll, writeJsonl } from '../src/snapshot';
import { buildReverseDelta, toCommitBatches } from '../src/reverse-delta';

/** Full table scan: the rollback reads every item once (a one-off, off-peak, operator-run job). */
const scanTable = async (tableName: string, endpoint: string | undefined): Promise<Item[]> => {
  const { client } = connectDynamo({ endpoint });
  const items: Item[] = [];
  let start: Record<string, unknown> | undefined;
  do {
    const out = (await client.send(new ScanCommand({ TableName: tableName, ExclusiveStartKey: start }))) as ScanCommandOutput;
    items.push(...(out.Items ?? []));
    start = out.LastEvaluatedKey;
  } while (start);
  return items;
};

export const runReverseDelta = async (args: ParsedArgs): Promise<number> => {
  const cutover = requireFlag(args, 'cutover');
  const out = requireFlag(args, 'out');
  const itemsFile = flagString(args, 'items');
  const items = itemsFile ? await readAll<Item>(itemsFile) : await scanTable(requireFlag(args, 'table'), flagString(args, 'endpoint') ?? process.env.DDB_ENDPOINT);
  const plan = buildReverseDelta(items, cutover);
  await mkdir(out, { recursive: true });
  await writeJsonl(path.join(out, 'reverse-delta.jsonl'), plan.writes);
  console.log(`reverse delta since ${cutover}: ${plan.writes.length} writes; not carried back ${JSON.stringify(plan.skipped)} -> ${path.join(out, 'reverse-delta.jsonl')}`);
  if (!flagBool(args, 'execute')) {
    console.log('DRY RUN (pass --execute to commit to Firestore)');
    return 0;
  }
  const tokenRef = flagString(args, 'token');
  const token = tokenRef ? await resolveSecret(tokenRef) : undefined;
  const client = new FirestoreRest({
    host: flagString(args, 'firestore-host', 'http://127.0.0.1:8080') as string,
    projectId: flagString(args, 'project', 'demo-courtmaster') as string,
    token: token ? async () => token : emulatorToken,
  });
  const batches = toCommitBatches(plan.writes, (p) => client.fullName(p));
  for (const [i, batch] of batches.entries()) {
    await client.commit(batch);
    console.log(`  committed batch ${i + 1}/${batches.length} (${batch.length} writes)`);
  }
  return 0;
};
