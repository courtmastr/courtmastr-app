// `cognito-export` and `cognito split-check`. cognito-export: users.csv for a Cognito user import job, plus the per-account plan and the O6 admin group plan.
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AdminDeleteUserCommand, CognitoIdentityProviderClient, DescribeUserPoolCommand, ListUsersCommand } from '@aws-sdk/client-cognito-identity-provider';
import { CognitoIdentityDirectory, connectDynamo, Table, toDirectoryUser, type DirectoryUser, type ProviderLink } from '@courtmastr/services-api';
import { flagBool, flagString, requireFlag, type ParsedArgs } from './args';
import { readSnapshot } from '../src/snapshot';
import { buildCognitoExport } from '../src/cognito';
import { assertApplyTarget, runSplitCheck, type SplitPool } from '../src/split-check';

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

// `cognito split-check` (issue 322, spec 07 section 10): read-only unless --apply. Credentials come from the AWS SDK
// default chain (environment or profile), never from flags.
const findRepoRoot = (from: string): string | null => {
  for (let dir = realpathSync(path.resolve(from)); ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, '.git'))) return dir;
    if (path.dirname(dir) === dir) return null;
  }
};

/** Real path of a path that may not exist yet: the nearest existing ancestor resolved, the rest appended. */
const realPathOf = (target: string): string => {
  const rest: string[] = [];
  let dir = target;
  while (!existsSync(dir) && path.dirname(dir) !== dir) {
    rest.unshift(path.basename(dir));
    dir = path.dirname(dir);
  }
  return path.join(realpathSync(dir), ...rest);
};

class CognitoSplitPool implements SplitPool {
  private readonly client: CognitoIdentityProviderClient;
  private readonly directory: CognitoIdentityDirectory;

  constructor(private readonly userPoolId: string, region?: string) {
    this.client = new CognitoIdentityProviderClient({ region });
    this.directory = new CognitoIdentityDirectory({ userPoolId, client: this.client });
  }

  async poolName(): Promise<string> {
    const out = await this.client.send(new DescribeUserPoolCommand({ UserPoolId: this.userPoolId }));
    return out.UserPool?.Name ?? '';
  }

  async listUsers(): Promise<DirectoryUser[]> {
    const users: DirectoryUser[] = [];
    let token: string | undefined;
    do {
      const page = await this.client.send(new ListUsersCommand({ UserPoolId: this.userPoolId, PaginationToken: token, Limit: 60 }));
      for (const u of page.Users ?? []) {
        const mapped = toDirectoryUser(u);
        if (mapped) users.push(mapped);
      }
      token = page.PaginationToken;
    } while (token);
    return users;
  }

  async deleteUser(username: string): Promise<void> {
    await this.client.send(new AdminDeleteUserCommand({ UserPoolId: this.userPoolId, Username: username }));
  }

  linkProvider(link: ProviderLink): Promise<void> {
    return this.directory.linkProvider(link);
  }
}

export const runCognitoSplitCheck = async (args: ParsedArgs): Promise<number> => {
  const userPoolId = requireFlag(args, 'user-pool-id');
  const tableName = requireFlag(args, 'table');
  const outFlag = path.resolve(requireFlag(args, 'out'));
  const region = flagString(args, 'region');
  const apply = flagBool(args, 'apply');
  const out = realPathOf(outFlag);
  const repo = findRepoRoot(process.cwd());
  if (repo && (out === repo || out.startsWith(`${repo}${path.sep}`))) throw new Error('--out must be outside the repository (the report is never committed)');
  if (apply && flagString(args, 'endpoint')) throw new Error('--apply refused: --endpoint is for local tables only');
  const pool = new CognitoSplitPool(userPoolId, region);
  if (apply) assertApplyTarget(await pool.poolName(), tableName, { env: flagString(args, 'env'), confirmEnv: flagString(args, 'confirm-env') });
  const table = new Table(connectDynamo({ endpoint: flagString(args, 'endpoint'), region }).client, tableName);
  const report = await runSplitCheck({ pool, table, apply });
  await mkdir(out, { recursive: true });
  await writeFile(path.join(out, 'split-report.json'), `${JSON.stringify(report, null, 2)}\n`);
  console.log(`cognito split-check (${report.mode}): ${JSON.stringify(report.counts)} -> ${path.join(out, 'split-report.json')}`);
  // Exit 2 when a person has to look: a link left to Pre Sign-up, rows that changed under the repair, or a wrong table.
  return report.counts.linkPending + report.counts.needsReview + report.counts.nativeNotInTable > 0 ? 2 : 0;
};
