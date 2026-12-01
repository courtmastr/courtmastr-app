// @vitest-environment node
// #320 option A: a legacy player link with no proof of ownership is dropped, but the player keeps its email claim.
// After the migration the real owner signs in on AWS with that verified email and the API links the player and its
// roster rows (autoLinkPlayersByEmail); the account that held the forged link gets nothing.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createFakeDocumentClient } from '@courtmastr/ddb-local-fake';
import { ensureTable, keys, Table, TEST_SCRYPT_COST, type Item } from '@courtmastr/services-api';
import { createLocalRuntime, createRequestListener, listen, type RunningServer } from '../../api/dev/server';
import { LOCAL_DEV_SECRETS } from '../../api/src/secrets';
import { transform } from '../src/transform';
import { validate } from '../src/validate';
import { loadItems } from '../src/load';
import type { AuthAccount, Snapshot, SourceDoc } from '../src/snapshot';
import { doc, OPTIONS } from './fixtures';

const VICTIM = 'vic@example.test';
let server: RunningServer;
let table: Table;

const signIn = async (sub: string, email: string): Promise<void> => {
  const res = await fetch(`${server.url}/__dev/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sub, uid: sub, email }) });
  const { accessToken } = (await res.json()) as { accessToken: string };
  // First sign-in on AWS: POST /me creates the profile and runs the link by verified email.
  const me = await fetch(`${server.url}/v1/me`, {
    method: 'POST',
    headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() },
    body: JSON.stringify({ displayName: sub }),
  });
  expect(me.status, await me.clone().text()).toBeLessThan(300);
};
const get = async (k: { PK: string; SK: string }): Promise<Item | undefined> => table.get(k, { consistent: true });

beforeAll(async () => {
  const docs: SourceDoc[] = [
    doc('users/uOrganizer', { displayName: 'Olly Organizer', email: 'olly@example.test' }),
    doc('tournaments/t1', { name: 'Relink Open', slug: 'relink-open', status: 'active', format: 'single_elimination', sport: 'badminton', startDate: '2026-05-02T08:00:00.000Z', endDate: '2026-05-02T20:00:00.000Z', createdBy: 'uOrganizer', organizerIds: ['uOrganizer'] }),
    doc('players/gpForged', { firstName: 'Vic', lastName: 'Tim', email: VICTIM, userId: 'uAttacker', isVerified: true }),
    doc('tournaments/t1/players/pVic', { firstName: 'Vic', lastName: 'Tim', email: VICTIM, globalPlayerId: 'gpForged', userId: 'uAttacker' }),
  ];
  const auth: AuthAccount[] = [{ localId: 'uAttacker', email: 'mallory@example.test', emailVerified: true, providerUserInfo: [{ providerId: 'password' }] }];
  const snapshot: Snapshot = { docs, auth, storage: [] };
  const result = transform(snapshot, { ...OPTIONS, pinPepper: LOCAL_DEV_SECRETS.volunteerPinPepper });
  expect(validate(result, docs).ok).toBe(true);
  expect(result.sections.untrustedPlayerLinks).toEqual([
    { playerId: 'gpForged', userId: 'uAttacker', reason: 'email_mismatch' },
    { playerId: 'pVic', userId: 'uAttacker', reason: 'global_player_unproven', tournamentId: 't1' },
  ]);
  const client = createFakeDocumentClient();
  const tableName = `cm-relink-${Math.random().toString(36).slice(2, 8)}`;
  await ensureTable(client, tableName);
  table = new Table(client, tableName);
  expect(await loadItems(table, result.items, { execute: true })).toMatchObject({ conflicts: [], failed: [] });
  const runtime = await createLocalRuntime({ client, tableName, issuerUrl: 'http://localhost/__dev', scryptCost: TEST_SCRYPT_COST });
  server = await listen(createRequestListener({ app: runtime.app, issuer: runtime.issuer, deps: runtime.deps, identity: runtime.identity, objects: runtime.objects }), 0, '127.0.0.1');
  runtime.setBaseUrl(server.url);
}, 60_000);

afterAll(async () => {
  await server?.close();
});

describe('relink of a dropped legacy link by verified email (#320)', () => {
  it('the account behind the forged link gets nothing on sign-in', async () => {
    await signIn('uAttacker', 'mallory@example.test');
    expect(await get(keys.globalPlayer('gpForged'))).toMatchObject({ userId: null, isVerified: false });
    expect(await get(keys.userPlayerLink('uAttacker', 'gpForged'))).toBeUndefined();
    expect((await get(keys.player('t1', 'pVic')))?.userId ?? null).toBeNull();
  });

  it('the owner of the verified email links the player and its roster row', async () => {
    await signIn('uVicAws', VICTIM);
    expect(await get(keys.globalPlayer('gpForged'))).toMatchObject({ userId: 'uVicAws', isVerified: true });
    expect(await get(keys.userPlayerLink('uVicAws', 'gpForged'))).toBeDefined();
    expect(await get(keys.player('t1', 'pVic'))).toMatchObject({ userId: 'uVicAws' });
  });
});
