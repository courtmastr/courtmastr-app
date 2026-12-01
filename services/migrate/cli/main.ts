// courtmastr-migrate: the E11 ETL CLI (DDB section 10). Every command that writes somewhere other than a local
// output directory is a dry run unless --execute is passed. Secrets are env:/file: references only.
//   npm run migrate -w @courtmastr/services-migrate -- <command> [flags]
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { flagBool, flagString, parseArgs, requireFlag, type ParsedArgs } from './args';
import { resolveSecret } from './secrets';
import { emulatorToken, FirestoreRest } from '../src/firestore/rest';
import { extractSnapshot, listEmulatorAuthAccounts, listStorageObjects, readAuthExport } from '../src/extract';
import { readAll, readSnapshot, writeJsonl, type AuthAccount, type StorageObject } from '../src/snapshot';
import { transform } from '../src/transform';
import { validate } from '../src/validate';
import { buildReport, renderMarkdown } from '../src/report';
import type { Item } from '@courtmastr/services-api';
import { runLoad, runImportFiles } from './load-command';
import { runCognitoExport, runCognitoSplitCheck } from './cognito-command';
import { runStorageCopy } from './storage-command';
import { runParity } from './parity-command';
import { runReverseDelta } from './reverse-delta-command';
import { runSeedLegacy } from './seed-legacy';

const USAGE = `courtmastr-migrate <command> [flags]

  extract          --out DIR [--firestore-host URL] [--project ID] [--token env:VAR|file:PATH]
                   [--auth-emulator URL | --auth-export FILE] [--storage-host URL --bucket NAME]
  transform        --snapshot DIR --out DIR [--asset-base-url URL] [--pin-secret REF --pin-pepper REF]
                   [--approved-admins FILE] [--timezone TZ] [--run-at ISO]     (exit 2 when blocked)
                   [--stale-score-event-days N]   (failed pending score events older than N days: default 7)
  load             --items FILE --table NAME [--endpoint URL] [--checkpoint FILE]
                   [--execute (local --endpoint, or --env staging | --confirm-env NAME)]
  import-files     --items FILE --out DIR                (DynamoDB ImportTable gzip NDJSON parts)
  cognito-export   --snapshot DIR --out DIR [--approved-admins FILE] [--include-password-users]
  cognito split-check --user-pool-id ID --table NAME --out DIR [--region R] [--endpoint URL]
                   [--apply --env staging | --apply --confirm-env NAME]   (read-only unless --apply; issue 322)
  storage-plan     --snapshot DIR --out DIR
  storage-copy     --manifest FILE --bucket NAME [--source-host URL --token REF] [--dest-dir DIR] [--execute]
  parity           --snapshot DIR --api URL [--dev-token]  (or --table NAME --endpoint URL for in-process)
  reverse-delta    --items FILE|--table NAME --cutover ISO --out DIR [--firestore-host URL --project ID --token REF] [--execute]

  seed-legacy      --pin-secret REF [--rehearsal-a] [--day YYYY-MM-DD]  (local emulators only: legacy shapes for rehearsals)

Defaults point at the local emulators (Firestore 127.0.0.1:8080, Auth 9099, Storage 9199, project demo-courtmaster).`;

const DEFAULT_PROJECT = 'demo-courtmaster';

const tokenSource = async (args: ParsedArgs): Promise<() => Promise<string>> => {
  const ref = flagString(args, 'token');
  if (!ref) return emulatorToken;
  const token = await resolveSecret(ref);
  return async () => token as string;
};

const extract = async (args: ParsedArgs): Promise<void> => {
  const out = requireFlag(args, 'out');
  const projectId = flagString(args, 'project', DEFAULT_PROJECT) as string;
  const token = await tokenSource(args);
  const client = new FirestoreRest({ host: flagString(args, 'firestore-host', 'http://127.0.0.1:8080') as string, projectId, token });
  let auth: AuthAccount[] = [];
  const authExport = flagString(args, 'auth-export');
  if (authExport) auth = readAuthExport(await readFile(authExport, 'utf8'));
  else if (!flagBool(args, 'no-auth')) auth = await listEmulatorAuthAccounts({ emulatorHost: flagString(args, 'auth-emulator', 'http://127.0.0.1:9099') as string, projectId });
  let storage: StorageObject[] = [];
  if (!flagBool(args, 'no-storage')) {
    storage = await listStorageObjects({
      host: flagString(args, 'storage-host', 'http://127.0.0.1:9199') as string,
      bucket: flagString(args, 'bucket', `${projectId}.appspot.com`) as string,
      token,
    });
  }
  const stats = await extractSnapshot({ client, outDir: out, auth, storage, source: `${projectId}`, now: new Date().toISOString() });
  console.log(`extracted ${stats.documents} documents (${stats.missingParents} missing parents), ${auth.length} auth accounts, ${storage.length} storage objects -> ${out}`);
};

const readApproved = async (args: ParsedArgs): Promise<string[] | undefined> => {
  const file = flagString(args, 'approved-admins');
  if (!file) return undefined;
  return (await readFile(file, 'utf8'))
    .split(/\r?\n/)
    .map((l) => l.replace(/#.*/, '').trim())
    .filter(Boolean);
};

const snapshotTime = async (dir: string): Promise<string | undefined> => {
  try {
    const manifest = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8')) as { extractedAt?: unknown };
    return typeof manifest.extractedAt === 'string' && !Number.isNaN(Date.parse(manifest.extractedAt)) ? manifest.extractedAt : undefined;
  } catch (err) {
    if ((err as { code?: string }).code === 'ENOENT') return undefined;
    throw err;
  }
};

const transformCommand = async (args: ParsedArgs): Promise<number> => {
  const snapshotDir = requireFlag(args, 'snapshot');
  const out = requireFlag(args, 'out');
  const snapshot = await readSnapshot(snapshotDir);
  // The snapshot's extraction time by default, so re-transforming one snapshot writes identical items (a rerun of
  // load then counts them unchanged instead of a PLATFORM/COUNTERS conflict).
  const runAt = flagString(args, 'run-at') ?? (await snapshotTime(snapshotDir)) ?? new Date().toISOString();
  const staleDays = flagString(args, 'stale-score-event-days');
  if (staleDays !== undefined && !/^\d+(\.\d+)?$/.test(staleDays)) throw new Error('--stale-score-event-days must be a number of days');
  const result = transform(snapshot, {
    runAt,
    pinSecret: await resolveSecret(flagString(args, 'pin-secret')),
    pinPepper: await resolveSecret(flagString(args, 'pin-pepper')),
    assetBaseUrl: flagString(args, 'asset-base-url', 'http://localhost:4566/courtmastr-assets') as string,
    defaultTimezone: flagString(args, 'timezone', 'America/Chicago') as string,
    approvedAdmins: await readApproved(args),
    ...(staleDays !== undefined ? { staleScoreEventDays: Number(staleDays) } : {}),
  });
  const validation = validate(result, snapshot.docs);
  const report = buildReport(result, snapshot.docs, validation, runAt);
  await mkdir(out, { recursive: true });
  // A blocked run leaves no items file, so nothing loadable exists until the blocking findings are resolved.
  if (report.ok) await writeJsonl(path.join(out, 'items.jsonl'), result.items);
  else await rm(path.join(out, 'items.jsonl'), { force: true });
  await writeJsonl(path.join(out, 'storage-manifest.jsonl'), result.storageManifest);
  await writeJsonl(path.join(out, 'url-rewrites.jsonl'), result.urlRewrites);
  await writeFile(path.join(out, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(path.join(out, 'report.md'), renderMarkdown(report));
  // Full emails for the owner's O6 decision: this file stays in the migration bucket, never in git or chat.
  await writeFile(path.join(out, 'role-report.json'), `${JSON.stringify(result.roles, null, 2)}\n`);
  await writeFile(path.join(out, 'pin-report.json'), `${JSON.stringify(result.sections.volunteerPins ?? [], null, 2)}\n`);
  console.log(
    `${report.ok ? 'PASS' : 'BLOCKED'}: ${report.sourceDocs} documents -> ${report.items} items; rejects ${JSON.stringify(report.rejectsByReason)}; blocking findings ${
      validation.findings.filter((f) => f.blocking).length
    }. Report: ${path.join(out, 'report.md')}`,
  );
  return report.ok ? 0 : 2;
};

const storagePlan = async (args: ParsedArgs): Promise<void> => {
  const snapshot = await readSnapshot(requireFlag(args, 'snapshot'));
  const out = requireFlag(args, 'out');
  const { buildStorageManifest } = await import('../src/storage');
  const manifest = buildStorageManifest(snapshot.storage);
  await writeJsonl(path.join(out, 'storage-manifest.jsonl'), manifest);
  console.log(`storage plan: ${manifest.length} objects (${manifest.filter((m) => m.action === 'copy').length} to copy) -> ${out}`);
};

export const readItems = (file: string): Promise<Item[]> => readAll<Item>(file);

const main = async (): Promise<number> => {
  const args = parseArgs(process.argv.slice(2));
  switch (args.command) {
    case 'extract':
      await extract(args);
      return 0;
    case 'transform':
      return transformCommand(args);
    case 'load':
      return runLoad(args);
    case 'import-files':
      return runImportFiles(args);
    case 'cognito-export':
      return runCognitoExport(args);
    case 'cognito':
      if (args.positional[0] === 'split-check') return runCognitoSplitCheck(args);
      console.log(USAGE);
      return 1;
    case 'storage-plan':
      await storagePlan(args);
      return 0;
    case 'storage-copy':
      return runStorageCopy(args);
    case 'parity':
      return runParity(args);
    case 'reverse-delta':
      return runReverseDelta(args);
    case 'seed-legacy':
      return runSeedLegacy(args);
    default:
      console.log(USAGE);
      return args.command && args.command !== 'help' ? 1 : 0;
  }
};

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    console.error('courtmastr-migrate failed:', err instanceof Error ? err.message : err);
    process.exitCode = 1;
  },
);
