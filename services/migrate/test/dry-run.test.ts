// @vitest-environment node
// Spec 07 7d: the one-command dry run. Preflight names every missing input without printing a value and refuses any
// target but local or staging; `--source seed --target local` runs the whole chain with no credentials.
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TEST_SCRYPT_COST } from '@courtmastr/services-api';
import { parseArgs } from '../cli/args';
import { preflight, runPlan, stagingApiProblem, type DryRunSummary } from '../cli/dry-run';

const args = (...argv: string[]): ReturnType<typeof parseArgs> => parseArgs(['dry-run', ...argv]);
const none = async (): Promise<boolean> => false;

describe('dry-run preflight (spec 07 7d)', () => {
  it('lists every missing firebase and staging input by name and never prints a value', async () => {
    const out = await mkdtemp(path.join(tmpdir(), 'dry-run-pre-'));
    const env = { VOLUNTEER_PIN_SECRET: 'legacy-secret-value', PARITY_TOKEN: 'parity-secret-value' };
    const check = await preflight(args('--source', 'firebase', '--target', 'staging', '--out', out, '--auth-export', '/nope/users.json'), env, none);
    expect(check.plan).toBeUndefined();
    const text = check.missing.join('\n');
    for (const name of ['--project', '--bucket', 'FIREBASE_RO_TOKEN', 'file /nope/users.json', '--approved-admins', '--org', '--tournament-slug', '--api', '--asset-base-url', 'VOLUNTEER_PIN_PEPPER', 'REHEARSAL_TOKENS_JSON']) {
      expect(text).toContain(name);
    }
    // Present inputs are not listed, and no value reaches the output.
    expect(text).not.toContain('VOLUNTEER_PIN_SECRET');
    expect(text).not.toContain('PARITY_TOKEN');
    expect(text).not.toContain('secret-value');
  });

  it('refuses any target but local or staging, and an --out inside the repository', async () => {
    const prod = await preflight(args('--target', 'prod', '--out', await mkdtemp(path.join(tmpdir(), 'dry-run-pre-'))), {}, none);
    expect(prod.plan).toBeUndefined();
    expect(prod.missing.join('\n')).toContain('prod is refused');
    const inRepo = await preflight(args('--out', path.resolve(__dirname, 'dry-run-out')), {}, none);
    expect(inRepo.missing.join('\n')).toContain('outside the repository');
  });

  it('refuses a staging table that is not courtmastr-staging', async () => {
    const check = await preflight(args('--target', 'staging', '--table', 'courtmastr-prod', '--out', await mkdtemp(path.join(tmpdir(), 'dry-run-pre-'))), {}, none);
    expect(check.missing.join('\n')).toContain('not courtmastr-staging');
  });

  it('refuses a staging --api that is not https or not the STAGING_API_ORIGIN host, and any production host', async () => {
    const env = { STAGING_API_ORIGIN: 'https://api.staging.courtmastr.app' };
    expect(stagingApiProblem('https://api.staging.courtmastr.app/v1', env)).toBeUndefined();
    expect(stagingApiProblem('https://api.staging.courtmastr.app', env)).toBeUndefined();
    expect(stagingApiProblem('http://api.staging.courtmastr.app', env)).toContain('https');
    expect(stagingApiProblem('https://api.courtmastr.app', env)).toContain('production');
    expect(stagingApiProblem('https://api.courtmastr.app', { STAGING_API_ORIGIN: 'https://api.courtmastr.app' })).toContain('production');
    expect(stagingApiProblem('https://d111.cloudfront.net', env)).toContain('not the staging origin');
    expect(stagingApiProblem('https://api.staging.courtmastr.app', {})).toContain('STAGING_API_ORIGIN');
    // Preflight lists it with the other missing inputs, so nothing runs.
    const check = await preflight(args('--target', 'staging', '--api', 'https://api.courtmastr.app', '--out', await mkdtemp(path.join(tmpdir(), 'dry-run-pre-'))), env, none);
    expect(check.plan).toBeUndefined();
    expect(check.missing.join('\n')).toContain('production');
  });

  it('needs nothing for the seed on the local target', async () => {
    const check = await preflight(args('--out', await mkdtemp(path.join(tmpdir(), 'dry-run-pre-'))), {}, none);
    expect(check.missing).toEqual([]);
    expect(check.plan).toMatchObject({ source: 'seed', target: 'local', races: 10 });
  });
});

describe('dry-run --source seed --target local (spec 07 7d)', () => {
  it('runs extract, transform, load, parity, all four rehearsals and the acceptance report', async () => {
    const out = await mkdtemp(path.join(tmpdir(), 'dry-run-seed-'));
    const check = await preflight(args('--out', out, '--races', '1'));
    expect(check.missing).toEqual([]);
    const lines: string[] = [];
    const summary = await runPlan(check.plan!, { log: (l) => lines.push(l), scryptCost: TEST_SCRYPT_COST });
    expect(summary.stages.filter((s) => !s.ok), lines.join('\n')).toEqual([]);
    expect(summary.stages.map((s) => s.stage)).toEqual(['extract', 'transform', 'load', 'parity', 'rehearsal a-fresh', 'rehearsal b-fresh', 'rehearsal a-migrated', 'rehearsal b-migrated', 'acceptance report']);
    expect(summary).toMatchObject({ ok: true, stoppedAt: null });
    const written = JSON.parse(await readFile(path.join(out, 'summary.json'), 'utf8')) as DryRunSummary;
    expect(written.ok).toBe(true);
    // Manual values (reconciliations, idle cost, latency) are not part of the dry run, so the report says incomplete.
    expect(await readFile(summary.acceptanceReport as string, 'utf8')).toMatch(/incomplete/i);
  }, 600_000);
});
