// @vitest-environment node
// Spec 07 7b: both rehearsal scripts run against the local API at --races 3 on every CI run (fresh seed). The
// migrated seed of Rehearsal A runs in services/migrate/test/rehearsal-a-migrated.test.ts. The per-user rate limits
// of attendance and bibs are lifted here only: every race copy checks nine people in with the same desk token.
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from '../../services/api/test/support/harness';
import { runRehearsalA } from '../../scripts/testing/rehearsal-a.mjs';
import { runRehearsalB } from '../../scripts/testing/rehearsal-b.mjs';
import type { RehearsalOptions } from '../../scripts/testing/rehearsal-runner.mjs';

let h: Harness;

beforeAll(async () => {
  h = await startHarness({ rateLimitOverrides: { recordPlayerAttendance: null, claimPlayerBib: null } });
}, 60_000);

afterAll(async () => {
  await h?.close();
});

const options = async (name: string): Promise<RehearsalOptions> => ({
  api: h.server.url,
  seed: 'fresh',
  races: 3,
  out: await mkdtemp(path.join(tmpdir(), `${name}-`)),
  devTokens: true,
  tokensJson: undefined,
  tokensEnv: 'REHEARSAL_TOKENS_JSON',
  tournamentSlug: undefined,
  orgId: undefined,
  day: undefined,
});

describe('rehearsals on the local API (spec 07 7b)', () => {
  it('Rehearsal A: no failed step', async () => {
    const result = await runRehearsalA(await options('rehearsal-a'));
    const failed = result.rows.filter((r) => r.outcome === 'fail');
    expect(failed, JSON.stringify(failed, null, 2)).toEqual([]);
    // The phone checks ran with dev player sign-ins (not skipped).
    expect(result.rows.filter((r) => r.step.endsWith('.player')).map((r) => r.outcome)).toEqual(['pass', 'pass', 'pass']);
  }, 300_000);

  it('Rehearsal B: no failed step', async () => {
    const result = await runRehearsalB(await options('rehearsal-b'));
    const failed = result.rows.filter((r) => r.outcome === 'fail');
    expect(failed, JSON.stringify(failed, null, 2)).toEqual([]);
    expect(result.rows.find((r) => r.step === '2.player')?.outcome).toBe('pass');
  }, 300_000);
});
