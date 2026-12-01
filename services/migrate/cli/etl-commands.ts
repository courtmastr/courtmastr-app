// `extract` and `transform`: the first two ETL stages, shared by main.ts and the 7d dry run (dry-run.ts).
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { flagBool, flagString, requireFlag, type ParsedArgs } from './args';
import { resolveSecret } from './secrets';
import { emulatorToken, FirestoreRest } from '../src/firestore/rest';
import { extractSnapshot, listEmulatorAuthAccounts, listStorageObjects, readAuthExport } from '../src/extract';
import { readSnapshot, writeJsonl, type AuthAccount, type StorageObject } from '../src/snapshot';
import { transform } from '../src/transform';
import { validate } from '../src/validate';
import { buildReport, renderMarkdown } from '../src/report';

const DEFAULT_PROJECT = 'demo-courtmaster';

const tokenSource = async (args: ParsedArgs): Promise<() => Promise<string>> => {
  const ref = flagString(args, 'token');
  if (!ref) return emulatorToken;
  const token = await resolveSecret(ref);
  return async () => token as string;
};

export const extract = async (args: ParsedArgs): Promise<void> => {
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

export const transformCommand = async (args: ParsedArgs): Promise<number> => {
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

