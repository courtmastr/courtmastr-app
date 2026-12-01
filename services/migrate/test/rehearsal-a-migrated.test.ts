// @vitest-environment node
// Spec 07 7b: the Rehearsal A setup in the legacy shape (seed-legacy --rehearsal-a) transforms cleanly, loads, and the
// rehearsal script runs against it with --seed migrated: no failed step.
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createFakeDocumentClient } from '@courtmastr/ddb-local-fake';
import { ensureTable, Table, TEST_SCRYPT_COST } from '@courtmastr/services-api';
import { createLocalRuntime, createRequestListener, listen, type RunningServer } from '../../api/dev/server';
import { LOCAL_DEV_SECRETS } from '../../api/src/secrets';
import { transform } from '../src/transform';
import { validate } from '../src/validate';
import { loadItems } from '../src/load';
import type { Snapshot, SourceData } from '../src/snapshot';
import { REHEARSAL_A_ORG, REHEARSAL_A_PHONES, REHEARSAL_A_SLUG, rehearsalADocs, rehearsalAPhoneEmail } from '../cli/rehearsal-a-legacy';
import { runRehearsalA } from '../../../scripts/testing/rehearsal-a.mjs';
import { doc, OPTIONS } from './fixtures';

const ORGANIZER = 'uRehearsalOrganizer';
let server: RunningServer;

const mint = async (sub: string, groups: string[] = [], email?: string): Promise<string> => {
  const res = await fetch(`${server.url}/__dev/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sub, uid: sub, groups, email }) });
  return ((await res.json()) as { accessToken: string }).accessToken;
};

beforeAll(async () => {
  const legacy = await rehearsalADocs(ORGANIZER, '2026-05-02');
  const docs = [doc(`users/${ORGANIZER}`, { displayName: 'Rehearsal Organizer', email: 'rehearsal.organizer@example.test' }), ...Object.entries(legacy).map(([p, data]) => doc(p, data as SourceData))];
  const snapshot: Snapshot = { docs, auth: [], storage: [] };
  const result = transform(snapshot, { ...OPTIONS, pinPepper: LOCAL_DEV_SECRETS.volunteerPinPepper });
  const validation = validate(result, docs);
  expect(validation.ok, JSON.stringify(validation)).toBe(true);
  const client = createFakeDocumentClient();
  const tableName = `cm-rehearsal-a-${Math.random().toString(36).slice(2, 8)}`;
  await ensureTable(client, tableName);
  expect(await loadItems(new Table(client, tableName), result.items, { execute: true })).toMatchObject({ conflicts: [], failed: [] });
  const runtime = await createLocalRuntime({ client, tableName, issuerUrl: 'http://localhost/__dev', scryptCost: TEST_SCRYPT_COST });
  server = await listen(createRequestListener({ app: runtime.app, issuer: runtime.issuer, deps: runtime.deps, identity: runtime.identity, objects: runtime.objects }), 0, '127.0.0.1');
  runtime.setBaseUrl(server.url);
}, 60_000);

afterAll(async () => {
  await server?.close();
});

describe('Rehearsal A on migrated data (spec 07 7b)', () => {
  it('runs every step against the legacy setup with no failure', async () => {
    const phones: Record<string, string> = {};
    for (const name of REHEARSAL_A_PHONES) phones[`player:${name}`] = await mint(`uPhone${name}`, [], rehearsalAPhoneEmail(name));
    const tokensJson = JSON.stringify({ admin: await mint('uRehearsalAdmin', ['admin']), organizer: await mint(ORGANIZER), ...phones });
    const out = await mkdtemp(path.join(tmpdir(), 'rehearsal-a-'));
    const result = await runRehearsalA({ api: server.url, seed: 'migrated', races: 1, out, devTokens: false, tokensJson, tokensEnv: 'TEST', orgId: REHEARSAL_A_ORG, tournamentSlug: REHEARSAL_A_SLUG, day: undefined });
    const failed = result.rows.filter((r) => r.outcome === 'fail');
    expect(failed, JSON.stringify(failed, null, 2)).toEqual([]);
    expect(result.totals.pass).toBeGreaterThan(30);
    // The phone checks ran (player sign-ins linked by email to the migrated roster), not skipped.
    expect(result.rows.filter((r) => r.step.endsWith('.player')).map((r) => r.outcome)).toEqual(['pass', 'pass', 'pass']);
  }, 300_000);
});
