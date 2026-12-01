// courtmastr-migrate: the E11 ETL CLI (DDB section 10). Every command that writes somewhere other than a local
// output directory is a dry run unless --execute is passed. Secrets are env:/file: references only.
//   npm run migrate -w @courtmastr/services-migrate -- <command> [flags]
import path from 'node:path';
import { parseArgs, requireFlag, type ParsedArgs } from './args';
import { readAll, readSnapshot, writeJsonl } from '../src/snapshot';
import type { Item } from '@courtmastr/services-api';
import { runLoad, runImportFiles } from './load-command';
import { runCognitoExport, runCognitoSplitCheck } from './cognito-command';
import { runStorageCopy } from './storage-command';
import { runParity } from './parity-command';
import { runReverseDelta } from './reverse-delta-command';
import { runSeedLegacy } from './seed-legacy';
import { extract, transformCommand } from './etl-commands';
import { DRY_RUN_USAGE, runDryRun } from './dry-run';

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

${DRY_RUN_USAGE}

  seed-legacy      --pin-secret REF [--rehearsal-a] [--day YYYY-MM-DD]  (local emulators only: legacy shapes for rehearsals)

Defaults point at the local emulators (Firestore 127.0.0.1:8080, Auth 9099, Storage 9199, project demo-courtmaster).`;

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
    case 'dry-run':
      return runDryRun(args);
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
