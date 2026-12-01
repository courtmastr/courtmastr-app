// `parity`: compares the snapshot with the API. --dev-token asks a local dev server for an admin token
// (POST /__dev/token); in staging pass --token env:VAR with a parity service user's access token.
// Without --api, --table NAME --endpoint URL starts the local API runtime in-process over that DynamoDB Local
// table (the same wiring as `npm run api:dev`, on an ephemeral port) and reads through it with a dev admin token.
import { readFile, writeFile } from 'node:fs/promises';
import type { DocumentSender } from '@courtmastr/services-api';
import { flagBool, flagString, requireFlag, type ParsedArgs } from './args';
import { resolveSecret } from './secrets';
import { readSnapshot, type SourceDoc } from '../src/snapshot';
import { checkParity, httpApiReader, listedPersonsFromReport, rosterAliasesFromReport, type ApiReader } from '../src/parity';

const PII_CHECKS = new Set(['player_name']);

const devToken = async (api: string): Promise<string> => {
  // The issuer sits at the origin (/__dev/token); --api is the versioned base (http://127.0.0.1:3010/v1).
  const res = await fetch(`${new URL(api).origin}/__dev/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sub: 'migration-parity', groups: ['admin'] }),
  });
  if (!res.ok) throw new Error(`dev token: HTTP ${res.status}`);
  return ((await res.json()) as { accessToken: string }).accessToken;
};

export interface InProcessApi {
  readonly reader: ApiReader;
  close(): Promise<void>;
}

/**
 * The local API runtime over `tableName`, listening on 127.0.0.1 with an ephemeral port. `endpoint` must be
 * DynamoDB Local: the API's own local safety rails refuse any other host and real AWS credentials in the
 * environment. Tests pass a ready `client` (the in-process fake) instead.
 */
export const startInProcessApi = async (options: { tableName: string; endpoint?: string; client?: DocumentSender }): Promise<InProcessApi> => {
  const { assertLocalEnvironment, createLocalRuntime, createRequestListener, listen } = await import('../../api/dev/server');
  const { createLogger } = await import('../../api/src/logging');
  if (!options.client) {
    if (!options.endpoint) throw new Error('--endpoint is required for in-process parity (DynamoDB Local, e.g. http://localhost:8000)');
    assertLocalEnvironment({ ...process.env, DDB_ENDPOINT: options.endpoint });
  }
  // One INFO line per API read would flood the console; warnings and errors still show (POWERTOOLS_LOG_LEVEL overrides).
  const logger = createLogger({ logLevel: process.env.POWERTOOLS_LOG_LEVEL ? undefined : 'WARN' });
  const runtime = await createLocalRuntime({ tableName: options.tableName, ddbEndpoint: options.endpoint, client: options.client, logger });
  const server = await listen(createRequestListener({ logger, app: runtime.app, issuer: runtime.issuer, deps: runtime.deps, identity: runtime.identity, objects: runtime.objects }), 0, '127.0.0.1');
  runtime.setBaseUrl(server.url);
  try {
    const api = `${server.url}/v1`;
    return { reader: httpApiReader(api, await devToken(api)), close: () => server.close() };
  } catch (err) {
    await server.close();
    throw err;
  }
};

export const runParity = async (args: ParsedArgs): Promise<number> => {
  const snapshot = await readSnapshot(requireFlag(args, 'snapshot'));
  const api = flagString(args, 'api');
  let inProcess: InProcessApi | undefined;
  let reader: ApiReader;
  if (api) {
    const token = flagBool(args, 'dev-token') ? await devToken(api) : await resolveSecret(requireFlag(args, 'token'));
    reader = httpApiReader(api, token as string);
  } else {
    const tableName = flagString(args, 'table');
    if (!tableName) throw new Error('parity needs --api URL, or --table NAME --endpoint URL for the in-process API');
    inProcess = await startInProcessApi({ tableName, endpoint: flagString(args, 'endpoint') ?? process.env.DDB_ENDPOINT });
    reader = inProcess.reader;
  }
  try {
    return await reportParity(args, snapshot.docs, reader);
  } finally {
    await inProcess?.close();
  }
};

const reportParity = async (args: ParsedArgs, docs: readonly SourceDoc[], reader: ApiReader): Promise<number> => {
  const only = flagString(args, 'tournaments');
  // --report report.json: documents the dry run rejected are not expected in the API.
  const reportFile = flagString(args, 'report');
  const report = reportFile ? (JSON.parse(await readFile(reportFile, 'utf8')) as { rejects?: { path: string }[] }) : undefined;
  const excludePaths = report ? new Set((report.rejects ?? []).map((r) => r.path)) : undefined;
  // Rows of merged duplicate players live on as the survivor's row (report section mergedPlayers).
  const rosterAliases = report ? rosterAliasesFromReport(report) : undefined;
  const listedPersons = report ? listedPersonsFromReport(report) : undefined;
  const result = await checkParity(docs, reader, { tournaments: only ? only.split(',') : undefined, checkPublic: flagBool(args, 'check-public'), excludePaths, rosterAliases, listedPersons });
  const out = flagString(args, 'out');
  if (out) await writeFile(out, `${JSON.stringify(result, null, 2)}\n`);
  const byCheck: Record<string, number> = {};
  for (const m of result.mismatches) byCheck[m.check] = (byCheck[m.check] ?? 0) + 1;
  console.log(`parity ${result.ok ? 'PASS' : 'FAIL'}: ${result.tournaments} tournaments, ${result.checks} checks ${JSON.stringify(result.checksByName)}, ${result.mismatches.length} mismatches ${JSON.stringify(byCheck)}`);
  // Player names are PII: the console shows only the key, the values go to the --out file.
  for (const m of result.mismatches.slice(0, 20)) {
    const values = PII_CHECKS.has(m.check) ? '(values in --out)' : `expected ${JSON.stringify(m.expected)} got ${JSON.stringify(m.actual)}`;
    console.log(`  ${m.tournamentId} ${m.check} ${m.key}: ${values}`);
  }
  return result.ok ? 0 : 4;
};
