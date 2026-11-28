// `cognito-export`: users.csv for a Cognito user import job, plus the per-account plan and the O6 admin group plan.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { flagBool, flagString, requireFlag, type ParsedArgs } from './args';
import { readSnapshot } from '../src/snapshot';
import { buildCognitoExport } from '../src/cognito';

export const runCognitoExport = async (args: ParsedArgs): Promise<number> => {
  const snapshot = await readSnapshot(requireFlag(args, 'snapshot'));
  const out = requireFlag(args, 'out');
  const approvedFile = flagString(args, 'approved-admins');
  const approvedAdmins = approvedFile
    ? (await readFile(approvedFile, 'utf8'))
        .split(/\r?\n/)
        .map((l) => l.replace(/#.*/, '').trim())
        .filter(Boolean)
    : undefined;
  const result = buildCognitoExport(snapshot.auth, { includePasswordUsers: flagBool(args, 'include-password-users'), approvedAdmins });
  await mkdir(out, { recursive: true });
  await writeFile(path.join(out, 'cognito-users.csv'), result.csv);
  await writeFile(path.join(out, 'cognito-plan.json'), `${JSON.stringify({ counts: result.counts, accounts: result.plan }, null, 2)}\n`);
  await writeFile(path.join(out, 'admin-group-plan.json'), `${JSON.stringify(result.adminGroup, null, 2)}\n`);
  console.log(`cognito export: ${JSON.stringify(result.counts)}; admin group: ${result.adminGroup.filter((a) => a.status === 'add').length} to add, ${result.adminGroup.filter((a) => a.status !== 'add').length} pending -> ${out}`);
  return 0;
};
