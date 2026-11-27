// `parity`: compares the snapshot with the API. --dev-token asks a local dev server for an admin token
// (POST /__dev/token); in staging pass --token env:VAR with a parity service user's access token.
import { readFile, writeFile } from 'node:fs/promises';
import { flagBool, flagString, requireFlag, type ParsedArgs } from './args';
import { resolveSecret } from './secrets';
import { readSnapshot } from '../src/snapshot';
import { checkParity, httpApiReader } from '../src/parity';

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

export const runParity = async (args: ParsedArgs): Promise<number> => {
  const snapshot = await readSnapshot(requireFlag(args, 'snapshot'));
  const api = requireFlag(args, 'api');
  const token = flagBool(args, 'dev-token') ? await devToken(api) : await resolveSecret(requireFlag(args, 'token'));
  const only = flagString(args, 'tournaments');
  // --report report.json: documents the dry run rejected are not expected in the API.
  const reportFile = flagString(args, 'report');
  const excludePaths = reportFile ? new Set(((JSON.parse(await readFile(reportFile, 'utf8')) as { rejects?: { path: string }[] }).rejects ?? []).map((r) => r.path)) : undefined;
  const result = await checkParity(snapshot.docs, httpApiReader(api, token as string), { tournaments: only ? only.split(',') : undefined, checkPublic: flagBool(args, 'check-public'), excludePaths });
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
