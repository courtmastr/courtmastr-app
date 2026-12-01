// `dry-run` (spec 07 section 4, 7d): one command for the whole migration dry run. Stages, in order:
//   preflight -> extract -> transform (validators run inside) -> load -> parity -> rehearsals A and B, fresh and
//   migrated, at one commit -> acceptance report.
// Preflight lists every missing input by environment variable name or file path and exits before any stage runs; it
// never prints a value. Secrets are env:NAME or file:PATH references only. Each stage writes into --out/<stage>, and
// the run stops at the first blocking finding, naming the stage. --out must be outside the repository.
//   --source seed      the legacy seed (seed-legacy shapes plus the Rehearsal A setup), built in memory: no
//                      emulators and no credentials.
//   --source firebase  the real Firestore snapshot (RUNBOOK "Inputs the owner provides").
//   --target local     an in-process API over the in-memory DynamoDB fake, with dev tokens. Nothing leaves the machine.
//   --target staging   the staging API and the courtmastr-staging table. Anything else is refused.
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createFakeDocumentClient } from '@courtmastr/ddb-local-fake';
import { connectDynamo, ensureTable, Table, type DocumentSender, type Item, type ScryptCost } from '@courtmastr/services-api';
import type { ParsedArgs } from './args';
import { resolveSecret } from './secrets';
import { extract, transformCommand } from './etl-commands';
import { legacyDocs, LEGACY_ORGANIZER, LEGACY_TOURNAMENT } from './seed-legacy';
import { REHEARSAL_A_ORG, REHEARSAL_A_PHONES, REHEARSAL_A_SLUG, rehearsalADocs, rehearsalAPhoneEmail } from './rehearsal-a-legacy';
import { readAll, readSnapshot, SNAPSHOT_FILES, writeJsonl, type AuthAccount, type SourceData, type SourceDoc, type StorageObject } from '../src/snapshot';
import { assertLoadTarget, loadItems, type LoadSummary } from '../src/load';
import { checkParity, httpApiReader, listedPersonsFromReport, rosterAliasesFromReport, type ApiReader } from '../src/parity';
import type { RehearsalOptions, RehearsalResult } from '../../../scripts/testing/rehearsal-runner.mjs';

// The rehearsal and report scripts are loaded from the repository at run time, never bundled: bundled, their
// "run when executed directly" guards would fire and the report's repository root would point at the bundle cache.
const repoRoot = (): string => {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  while (!existsSync(path.join(dir, 'scripts', 'testing', 'rehearsal-runner.mjs'))) {
    const up = path.dirname(dir);
    if (up === dir) throw new Error('dry-run: cannot find scripts/testing in any parent directory');
    dir = up;
  }
  return dir;
};

const script = async <T>(name: string): Promise<T> => (await import(pathToFileURL(path.join(repoRoot(), 'scripts', 'testing', name)).href)) as T;
type RehearsalAModule = typeof import('../../../scripts/testing/rehearsal-a.mjs');
type RehearsalBModule = typeof import('../../../scripts/testing/rehearsal-b.mjs');
type AcceptanceModule = typeof import('../../../scripts/testing/acceptance-report.mjs');

export type DryRunSource = 'seed' | 'firebase';
export type DryRunTarget = 'local' | 'staging';

export interface DryRunPlan {
  readonly source: DryRunSource;
  readonly target: DryRunTarget;
  readonly out: string;
  readonly races: number;
  readonly day: string;
  readonly flags: ReadonlyMap<string, string | true>;
}

export interface Preflight {
  readonly plan?: DryRunPlan;
  /** Missing inputs, each named by its flag, environment variable or file path. Never a value. */
  readonly missing: readonly string[];
}

export interface StageRecord {
  readonly stage: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface DryRunSummary {
  readonly source: DryRunSource;
  readonly target: DryRunTarget;
  readonly ok: boolean;
  /** The stage that blocked the run, or null when every stage passed. */
  readonly stoppedAt: string | null;
  readonly stages: readonly StageRecord[];
  readonly acceptanceReport?: string;
}

const STAGING_TABLE = 'courtmastr-staging';

/** Defaults for the secret references (RUNBOOK "Inputs the owner provides"). */
const DEFAULT_REFS = {
  token: 'env:FIREBASE_RO_TOKEN',
  'pin-secret': 'env:VOLUNTEER_PIN_SECRET',
  'pin-pepper': 'env:VOLUNTEER_PIN_PEPPER',
  'parity-token': 'env:PARITY_TOKEN',
} as const;

const defaultDay = (now: Date): string => new Date(now.getTime() + 21 * 86_400_000).toISOString().slice(0, 10);

const flag = (flags: ReadonlyMap<string, string | true>, name: string): string | undefined => {
  const v = flags.get(name);
  return typeof v === 'string' ? v : undefined;
};

/** Describes a missing secret reference without reading its value. */
const missingRef = async (name: string, ref: string, env: NodeJS.ProcessEnv, exists: (file: string) => Promise<boolean>): Promise<string | undefined> => {
  if (ref.startsWith('env:')) return env[ref.slice(4)] ? undefined : `environment variable ${ref.slice(4)} (--${name})`;
  if (ref.startsWith('file:')) return (await exists(ref.slice(5))) ? undefined : `file ${ref.slice(5)} (--${name})`;
  return `--${name} must be an env:NAME or file:PATH reference`;
};

export const fileExists = async (file: string): Promise<boolean> => {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
};

/** Production hosts the dry run never talks to, whatever STAGING_API_ORIGIN says. */
const PROD_HOSTS = new Set(['courtmastr.app', 'www.courtmastr.app', 'api.courtmastr.app', 'app.courtmastr.app']);

/**
 * The staging --api guard: the rehearsals write through it and the tokens go to it, so it must be https and its host
 * must equal the host of STAGING_API_ORIGIN (set where the staging credentials live). A production host is refused
 * outright. Returns the problem, or undefined when the origin is the known staging one.
 */
export const stagingApiProblem = (api: string | undefined, env: NodeJS.ProcessEnv): string | undefined => {
  if (!api) return '--api URL (the staging API origin, without /v1)';
  let url: URL;
  try {
    url = new URL(api);
  } catch {
    return `--api is not a URL`;
  }
  if (url.protocol !== 'https:') return '--api must be an https origin';
  const host = url.hostname.toLowerCase();
  if (PROD_HOSTS.has(host)) return `--api ${host} is production: the dry run is refused there`;
  const known = env.STAGING_API_ORIGIN;
  if (!known) return 'environment variable STAGING_API_ORIGIN (the staging API origin that --api must match)';
  let knownHost: string;
  try {
    knownHost = new URL(known).hostname.toLowerCase();
  } catch {
    return 'environment variable STAGING_API_ORIGIN is not a URL';
  }
  if (PROD_HOSTS.has(knownHost)) return 'environment variable STAGING_API_ORIGIN names a production host: refused';
  if (host !== knownHost) return `--api ${host} is not the staging origin in STAGING_API_ORIGIN`;
  return undefined;
};

/** Checks every input the chosen source and target need, before anything runs. */
export const preflight = async (args: ParsedArgs, env: NodeJS.ProcessEnv = process.env, exists = fileExists, now = new Date()): Promise<Preflight> => {
  const missing: string[] = [];
  const flags = args.flags;
  if (flags.has('token') && flags.get('token') === true) missing.push('--token needs an env:NAME or file:PATH reference');
  const source = flag(flags, 'source') ?? 'seed';
  const target = flag(flags, 'target') ?? 'local';
  if (source !== 'seed' && source !== 'firebase') missing.push(`--source is seed or firebase (got ${source})`);
  if (target !== 'local' && target !== 'staging') missing.push(`--target is local or staging; ${target} is refused`);
  const out = flag(flags, 'out');
  if (!out) missing.push('--out DIR (outside the repository)');
  else {
    try {
      (await script<AcceptanceModule>('acceptance-report.mjs')).assertOutsideRepo(out);
    } catch (err) {
      missing.push((err as Error).message);
    }
  }
  const races = flag(flags, 'races') === undefined ? 10 : Number(flag(flags, 'races'));
  if (!Number.isInteger(races) || races < 1) missing.push('--races is a whole number of runs');
  const day = flag(flags, 'day') ?? defaultDay(now);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) missing.push('--day is YYYY-MM-DD');

  const ref = async (name: keyof typeof DEFAULT_REFS): Promise<void> => {
    const m = await missingRef(name, flag(flags, name) ?? DEFAULT_REFS[name], env, exists);
    if (m) missing.push(m);
  };
  const file = async (name: string): Promise<void> => {
    const value = flag(flags, name);
    if (!value) missing.push(`--${name} FILE`);
    else if (!(await exists(value))) missing.push(`file ${value} (--${name})`);
  };

  if (source === 'firebase') {
    if (!flag(flags, 'project')) missing.push('--project ID (the Firebase project)');
    if (!flag(flags, 'bucket')) missing.push('--bucket NAME (the app Storage bucket)');
    await ref('token');
    await ref('pin-secret');
    await file('auth-export');
    await file('approved-admins');
    // Without the Rehearsal A seed, the migrated rehearsals need the tournament to find and its organizer.
    for (const name of ['org', 'tournament-slug']) if (!flag(flags, name)) missing.push(`--${name} (the migrated tournament the rehearsals run on)`);
    if (target === 'local' && !flag(flags, 'organizer-uid')) missing.push('--organizer-uid (the migrated organizer the local dev token signs in as)');
  }
  if (target === 'staging') {
    const apiProblem = stagingApiProblem(flag(flags, 'api'), env);
    if (apiProblem) missing.push(apiProblem);
    if (!flag(flags, 'asset-base-url')) missing.push('--asset-base-url URL (the staging assets origin)');
    const table = flag(flags, 'table') ?? STAGING_TABLE;
    try {
      assertLoadTarget(table, { env: 'staging' });
    } catch (err) {
      missing.push((err as Error).message);
    }
    await ref('pin-pepper');
    await ref('parity-token');
    const tokensEnv = flag(flags, 'tokens-env') ?? 'REHEARSAL_TOKENS_JSON';
    if (!env[tokensEnv]) missing.push(`environment variable ${tokensEnv} (--tokens-env: role -> token JSON for the rehearsals)`);
  }
  if (missing.length > 0) return { missing };
  return { missing, plan: { source: source as DryRunSource, target: target as DryRunTarget, out: path.resolve(out as string), races, day, flags } };
};

/** Synthetic values for the seed run only (no real secret exists for the seed). */
const SEED_PIN_SECRET = 'dry-run-seed-legacy-pin-secret';
const SEED_STORAGE_HOST = 'http://127.0.0.1:9199';
const SEED_BUCKET = 'demo-courtmaster.appspot.com';

/** The legacy seed as a snapshot directory: seed-legacy's shapes plus the Rehearsal A setup, no emulators. */
export const writeSeedSnapshot = async (dir: string, day: string, now: Date): Promise<number> => {
  const docs: Record<string, Record<string, unknown>> = { ...legacyDocs(SEED_PIN_SECRET, SEED_STORAGE_HOST, SEED_BUCKET), ...(await rehearsalADocs(LEGACY_ORGANIZER, day)) };
  const createTime = now.toISOString();
  const rows: SourceDoc[] = Object.entries(docs).map(([p, data]) => ({ path: p, data: data as SourceData, createTime, updateTime: createTime }));
  const auth: AuthAccount[] = [{ localId: LEGACY_ORGANIZER, email: 'legacy.organizer@example.test', emailVerified: true, displayName: 'Legacy Organizer', hasPassword: true, providerUserInfo: [{ providerId: 'password' }] }];
  const storage: StorageObject[] = [
    { bucket: SEED_BUCKET, name: `tournaments/${LEGACY_TOURNAMENT}/branding/logo.png`, size: 68, contentType: 'image/png' },
    { bucket: SEED_BUCKET, name: `bug-reports/${LEGACY_ORGANIZER}/shot.png`, size: 68, contentType: 'image/png' },
    { bucket: SEED_BUCKET, name: `public-snapshots/${LEGACY_TOURNAMENT}.json`, size: 2, contentType: 'application/octet-stream' },
  ];
  await mkdir(dir, { recursive: true });
  await writeJsonl(path.join(dir, SNAPSHOT_FILES.docs), rows);
  await writeJsonl(path.join(dir, SNAPSHOT_FILES.auth), auth);
  await writeJsonl(path.join(dir, SNAPSHOT_FILES.storage), storage);
  await writeFile(path.join(dir, SNAPSHOT_FILES.manifest), `${JSON.stringify({ source: 'seed', extractedAt: createTime, authAccounts: auth.length, storageObjects: storage.length, documents: rows.length }, null, 2)}\n`);
  return rows.length;
};

const cliArgs = (command: string, entries: Record<string, string | true | undefined>): ParsedArgs => ({
  command,
  positional: [],
  flags: new Map(Object.entries(entries).filter((e): e is [string, string | true] => e[1] !== undefined)),
});

/** The API the load, parity and rehearsals talk to. Local: an in-process runtime over the in-memory fake. */
interface TargetApi {
  readonly origin: string;
  readonly client: DocumentSender;
  readonly tableName: string;
  readonly local: boolean;
  mint(sub: string, groups?: string[], email?: string): Promise<string>;
  close(): Promise<void>;
}

const localTarget = async (scryptCost?: ScryptCost): Promise<TargetApi> => {
  const { createLocalRuntime, createRequestListener, listen } = await import('../../api/dev/server');
  const { createLogger } = await import('../../api/src/logging');
  const logger = createLogger({ logLevel: process.env.POWERTOOLS_LOG_LEVEL ? undefined : 'WARN' });
  const client = createFakeDocumentClient();
  const tableName = `courtmastr-dry-run-${Date.now().toString(36)}`;
  await ensureTable(client, tableName);
  const runtime = await createLocalRuntime({ client, tableName, logger, ...(scryptCost ? { scryptCost } : {}) });
  const server = await listen(createRequestListener({ logger, app: runtime.app, issuer: runtime.issuer, deps: runtime.deps, identity: runtime.identity, objects: runtime.objects }), 0, '127.0.0.1');
  runtime.setBaseUrl(server.url);
  return {
    origin: server.url,
    client,
    tableName,
    local: true,
    mint: async (sub, groups = [], email) => {
      const res = await fetch(`${server.url}/__dev/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sub, uid: sub, groups, email }) });
      if (!res.ok) throw new Error(`dev token: HTTP ${res.status}`);
      return ((await res.json()) as { accessToken: string }).accessToken;
    },
    close: () => server.close(),
  };
};

const stagingTarget = (plan: DryRunPlan): TargetApi => ({
  origin: (flag(plan.flags, 'api') as string).replace(/\/+$/, '').replace(/\/v1$/, ''),
  client: connectDynamo({ region: flag(plan.flags, 'region') }).client,
  tableName: flag(plan.flags, 'table') ?? STAGING_TABLE,
  local: false,
  mint: () => Promise.reject(new Error('staging has no dev token issuer')),
  close: async () => undefined,
});

class Blocked extends Error {}

/** Runs every stage of a plan that passed preflight. Returns the summary; summary.json lands in plan.out. */
export interface RunOptions {
  readonly log?: (line: string) => void;
  readonly env?: NodeJS.ProcessEnv;
  /** Tests only: a cheaper scrypt cost for the local API. */
  readonly scryptCost?: ScryptCost;
}

export const runPlan = async (plan: DryRunPlan, options: RunOptions = {}): Promise<DryRunSummary> => {
  const log = options.log ?? console.log;
  const env = options.env ?? process.env;
  let current = 'extract';
  const stages: StageRecord[] = [];
  const dir = (stage: string): string => path.join(plan.out, stage);
  const pass = (stage: string, detail: string): void => {
    stages.push({ stage, ok: true, detail });
    log(`[dry-run] ${stage}: PASS ${detail}`);
  };
  const block = (stage: string, detail: string): never => {
    stages.push({ stage, ok: false, detail });
    log(`[dry-run] ${stage}: BLOCKED ${detail}`);
    throw new Blocked(stage);
  };
  await mkdir(plan.out, { recursive: true });
  const seed = plan.source === 'seed';
  let acceptance: string | undefined;
  let target: TargetApi | undefined;
  try {
    // extract
    const snapDir = dir('extract');
    if (seed) pass('extract', `${await writeSeedSnapshot(snapDir, plan.day, new Date())} seed documents`);
    else {
      await extract(
        cliArgs('extract', {
          out: snapDir,
          'firestore-host': flag(plan.flags, 'firestore-host') ?? 'https://firestore.googleapis.com',
          project: flag(plan.flags, 'project'),
          token: flag(plan.flags, 'token') ?? DEFAULT_REFS.token,
          'auth-export': flag(plan.flags, 'auth-export'),
          'storage-host': flag(plan.flags, 'storage-host') ?? 'https://storage.googleapis.com',
          bucket: flag(plan.flags, 'bucket'),
        }),
      );
      pass('extract', `${(await readSnapshot(snapDir)).docs.length} documents`);
    }

    // transform + validators
    current = 'transform';
    const transformDir = dir('transform');
    let pinPepperRef = flag(plan.flags, 'pin-pepper') ?? DEFAULT_REFS['pin-pepper'];
    let pinSecretRef = flag(plan.flags, 'pin-secret') ?? DEFAULT_REFS['pin-secret'];
    const { LOCAL_DEV_SECRETS } = await import('../../api/src/secrets');
    const synthetic = path.join(plan.out, 'synthetic');
    if (plan.target === 'local') {
      // The local API reads PINs with the dev pepper, so the transform hashes with it too (not a secret).
      await mkdir(synthetic, { recursive: true });
      await writeFile(path.join(synthetic, 'pin-pepper'), LOCAL_DEV_SECRETS.volunteerPinPepper);
      pinPepperRef = `file:${path.join(synthetic, 'pin-pepper')}`;
    }
    if (seed) {
      await mkdir(synthetic, { recursive: true });
      await writeFile(path.join(synthetic, 'pin-secret'), SEED_PIN_SECRET);
      pinSecretRef = `file:${path.join(synthetic, 'pin-secret')}`;
    }
    const code = await transformCommand(
      cliArgs('transform', {
        snapshot: snapDir,
        out: transformDir,
        'pin-secret': pinSecretRef,
        'pin-pepper': pinPepperRef,
        'approved-admins': flag(plan.flags, 'approved-admins'),
        'asset-base-url': flag(plan.flags, 'asset-base-url'),
        timezone: flag(plan.flags, 'timezone'),
      }),
    );
    if (code !== 0) block('transform', `blocking findings: see ${path.join(transformDir, 'report.md')}`);
    pass('transform', `report ${path.join(transformDir, 'report.md')}`);

    // load (never overwrites: a changed item is a conflict and blocks)
    current = 'load';
    target = plan.target === 'local' ? await localTarget(options.scryptCost) : stagingTarget(plan);
    if (!target.local) {
      assertLoadTarget(target.tableName, { env: 'staging' });
      const apiProblem = stagingApiProblem(flag(plan.flags, 'api'), env);
      if (apiProblem) throw new Error(apiProblem);
    }
    const items = await readAll<Item>(path.join(transformDir, 'items.jsonl'));
    const summary: LoadSummary = await loadItems(new Table(target.client, target.tableName), items, { execute: true });
    await mkdir(dir('load'), { recursive: true });
    await writeFile(path.join(dir('load'), 'load.json'), `${JSON.stringify({ table: target.tableName, total: summary.total, written: summary.written, unchanged: summary.unchanged, conflicts: summary.conflicts.length, failed: summary.failed.length }, null, 2)}\n`);
    if (summary.conflicts.length > 0 || summary.failed.length > 0) block('load', `${summary.conflicts.length} conflicts, ${summary.failed.length} failed`);
    pass('load', `${summary.total} items (${summary.written} written, ${summary.unchanged} unchanged)`);

    // parity, with the public pages
    current = 'parity';
    const reportFile = path.join(transformDir, 'report.json');
    const report = JSON.parse(await readFile(reportFile, 'utf8')) as { rejects?: { path: string }[] };
    const parityToken = target.local ? await target.mint('migration-parity', ['admin']) : ((await resolveSecret(flag(plan.flags, 'parity-token') ?? DEFAULT_REFS['parity-token'], env)) as string);
    const reader: ApiReader = httpApiReader(`${target.origin}/v1`, parityToken);
    const parity = await checkParity((await readSnapshot(snapDir)).docs, reader, {
      checkPublic: !target.local,
      excludePaths: new Set((report.rejects ?? []).map((r) => r.path)),
      rosterAliases: rosterAliasesFromReport(report),
      listedPersons: listedPersonsFromReport(report),
    });
    await mkdir(dir('parity'), { recursive: true });
    const parityFile = path.join(dir('parity'), 'parity.json');
    await writeFile(parityFile, `${JSON.stringify(parity, null, 2)}\n`);
    if (!parity.ok) block('parity', `${parity.mismatches.length} mismatches: see ${parityFile}`);
    pass('parity', `${parity.tournaments} tournaments, ${parity.checks} checks`);

    // rehearsals: fresh and migrated, A and B, all at the commit under test
    const orgId = seed ? REHEARSAL_A_ORG : flag(plan.flags, 'org');
    const slug = seed ? REHEARSAL_A_SLUG : flag(plan.flags, 'tournament-slug');
    const tokensEnv = flag(plan.flags, 'tokens-env') ?? 'REHEARSAL_TOKENS_JSON';
    let migratedTokens = target.local ? undefined : env[tokensEnv];
    if (target.local) {
      const organizer = seed ? LEGACY_ORGANIZER : (flag(plan.flags, 'organizer-uid') as string);
      const tokens: Record<string, string> = { admin: await target.mint('uDryRunAdmin', ['admin']), organizer: await target.mint(organizer) };
      if (seed) for (const name of REHEARSAL_A_PHONES) tokens[`player:${name}`] = await target.mint(`uPhone${name}`, [], rehearsalAPhoneEmail(name));
      migratedTokens = JSON.stringify(tokens);
    }
    const { runRehearsalA } = await script<RehearsalAModule>('rehearsal-a.mjs');
    const { runRehearsalB } = await script<RehearsalBModule>('rehearsal-b.mjs');
    const runs: Array<[key: string, run: (o: RehearsalOptions) => Promise<RehearsalResult>, seedKind: 'fresh' | 'migrated']> = [
      ['a-fresh', runRehearsalA, 'fresh'],
      ['b-fresh', runRehearsalB, 'fresh'],
      ['a-migrated', runRehearsalA, 'migrated'],
      ['b-migrated', runRehearsalB, 'migrated'],
    ];
    const resultFiles: Record<string, string> = {};
    for (const [key, run, kind] of runs) {
      current = `rehearsal ${key}`;
      const out = dir(`rehearsal-${key}`);
      const result = await run({
        api: target.origin,
        seed: kind,
        races: plan.races,
        out,
        devTokens: target.local && kind === 'fresh',
        tokensJson: kind === 'migrated' ? migratedTokens : target.local ? undefined : env[tokensEnv],
        tokensEnv,
        orgId: kind === 'migrated' ? orgId : undefined,
        tournamentSlug: kind === 'migrated' ? slug : undefined,
        day: kind === 'migrated' ? plan.day : undefined,
      });
      resultFiles[key] = path.join(out, 'result.json');
      if (result.totals.fail > 0) block(`rehearsal ${key}`, `${result.totals.fail} failed steps: see ${path.join(out, 'result.md')}`);
      pass(`rehearsal ${key}`, `${result.totals.pass} pass, ${result.totals.warn} warn, ${result.totals.gap} gap`);
    }

    current = 'acceptance report';
    // acceptance report (reads "incomplete" until the manual values and latency files are added)
    const argv = ['--out', dir('acceptance'), '--transform', reportFile, '--parity', parityFile];
    for (const [key, file] of Object.entries(resultFiles)) argv.push(`--${key}`, file);
    const manual = flag(plan.flags, 'manual');
    if (manual) argv.push('--manual', manual);
    acceptance = await (await script<AcceptanceModule>('acceptance-report.mjs')).main(argv);
    pass('acceptance report', acceptance);
  } catch (err) {
    if (!(err instanceof Blocked)) {
      const message = err instanceof Error ? err.message : String(err);
      stages.push({ stage: current, ok: false, detail: `error: ${message}` });
      log(`[dry-run] ${current}: ERROR ${message}`);
    }
  } finally {
    await target?.close();
  }
  const failed = stages.find((s) => !s.ok);
  const result: DryRunSummary = { source: plan.source, target: plan.target, ok: !failed, stoppedAt: failed?.stage ?? null, stages, ...(acceptance ? { acceptanceReport: acceptance } : {}) };
  await writeFile(path.join(plan.out, 'summary.json'), `${JSON.stringify(result, null, 2)}\n`);
  return result;
};

export const runDryRun = async (args: ParsedArgs): Promise<number> => {
  const check = await preflight(args);
  if (!check.plan) {
    console.log(`[dry-run] preflight: ${check.missing.length} missing input(s); nothing was run.`);
    for (const m of check.missing) console.log(`  - ${m}`);
    return 1;
  }
  console.log(`[dry-run] preflight: PASS (source ${check.plan.source}, target ${check.plan.target}, out ${check.plan.out})`);
  const summary = await runPlan(check.plan);
  console.log(summary.ok ? `[dry-run] PASS. Acceptance report: ${summary.acceptanceReport}` : `[dry-run] stopped at ${summary.stoppedAt}. Summary: ${path.join(check.plan.out, 'summary.json')}`);
  return summary.ok ? 0 : 2;
};

export const DRY_RUN_USAGE = `  dry-run          --out DIR [--source seed|firebase] [--target local|staging] [--races N] [--day YYYY-MM-DD]
                   firebase: --project ID --bucket NAME --auth-export FILE --approved-admins FILE --org ID
                             --tournament-slug SLUG [--token REF] [--pin-secret REF] (local: --organizer-uid UID)
                   staging:  --api URL --asset-base-url URL [--table courtmastr-staging] [--pin-pepper REF]
                             [--parity-token REF] [--tokens-env NAME]  [--manual FILE]   (spec 07 7d; exit 1 preflight, 2 blocked)`;
