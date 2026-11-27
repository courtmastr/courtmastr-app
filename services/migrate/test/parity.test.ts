// @vitest-environment node
// End-to-end over the in-process API (DDB 10.2 steps 4-9): transform the legacy fixture, load it, start the local
// API on that table and run the parity checker through the API's read paths. Also spot-checks a migrated volunteer
// PIN and the organizer's membership. With DDB_ENDPOINT set, the table lives in DynamoDB Local.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createFakeDocumentClient } from '@courtmastr/ddb-local-fake';
import { connectDynamo, ensureTable, Table, TEST_SCRYPT_COST, type Item } from '@courtmastr/services-api';
import { createLocalRuntime, createRequestListener, listen, type RunningServer } from '../../api/dev/server';
import { LOCAL_DEV_SECRETS } from '../../api/src/secrets';
import { transform } from '../src/transform';
import { validate } from '../src/validate';
import { loadItems } from '../src/load';
import { checkParity, expectedMatches, httpApiReader, listAll, type ApiReader } from '../src/parity';
import { indexSnapshot } from '../src/transform/source-index';
import { fixtureSnapshot, OPTIONS } from './fixtures';
import type { Snapshot } from '../src/snapshot';

/** The fixture without the documents that block an import (what an owner fixes before rehearsal 2). */
const BLOCKED = new Set([
  'users/bad id!',
  'organizations/org2',
  'players/gp4',
  'tournaments/t4',
  'tournaments/t1/categories/c1/levels/bad id',
  'tournaments/t1/categories/c1/level_assignments/r9',
  'tournaments/t1/players/bad id',
]);
const cleanSnapshot = (): Snapshot => {
  const s = fixtureSnapshot();
  return { ...s, docs: s.docs.filter((d) => !BLOCKED.has(d.path)) };
};

let server: RunningServer;
let api: ApiReader;
let items: Item[];
let rejected: Set<string>;
const snapshot = cleanSnapshot();

beforeAll(async () => {
  const result = transform(snapshot, { ...OPTIONS, pinPepper: LOCAL_DEV_SECRETS.volunteerPinPepper });
  expect(validate(result, snapshot.docs).ok).toBe(true);
  items = result.items;
  rejected = new Set(result.rejects.map((r) => r.path));
  const endpoint = process.env.DDB_ENDPOINT;
  const tableName = `cm-parity-${Math.random().toString(36).slice(2, 8)}`;
  const client = endpoint ? connectDynamo({ endpoint }).client : createFakeDocumentClient();
  await ensureTable(client, tableName);
  expect(await loadItems(new Table(client, tableName), items, { execute: true })).toMatchObject({ conflicts: [], failed: [] });
  const runtime = await createLocalRuntime({ client, tableName, issuerUrl: 'http://localhost/__dev', scryptCost: TEST_SCRYPT_COST });
  server = await listen(createRequestListener({ app: runtime.app, issuer: runtime.issuer, deps: runtime.deps, identity: runtime.identity, objects: runtime.objects }), 0, '127.0.0.1');
  runtime.setBaseUrl(server.url);
  const res = await fetch(`${server.url}/__dev/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sub: 'parity-admin', groups: ['admin'] }) });
  api = httpApiReader(`${server.url}/v1`, ((await res.json()) as { accessToken: string }).accessToken);
}, 60_000);

afterAll(async () => {
  await server?.close();
});

describe('parity through the API', () => {
  it('matches the source snapshot', async () => {
    const result = await checkParity(snapshot.docs, api, { excludePaths: rejected });
    expect(result.mismatches).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.tournaments).toBe(2);
    expect(result.checksByName).toMatchObject({ match_status: 2, standings_wins_losses: expect.any(Number), bracket_matches: 2 });
  });

  it('reports mismatches against a source that differs', async () => {
    const docs = snapshot.docs.map((d) =>
      d.path === 'tournaments/t1/categories/c1/match_scores/0' ? { ...d, data: { ...d.data, winnerId: 'r2', status: 'completed', scores: [{ score1: 1, score2: 2 }] } } : d.path === 'tournaments/t1' ? { ...d, data: { ...d.data, name: 'Renamed' } } : d,
    );
    const extra = [...docs, { path: 'tournaments/t1/courts/court9', data: { name: 'Extra' } }, { path: 'tournaments/t9', data: { name: 'Never loaded' } }];
    const result = await checkParity(extra, api, { checkPublic: true });
    const checks = new Set(result.mismatches.map((m) => m.check));
    for (const c of ['tournament_name', 'match_winner', 'match_scores', 'count_courts', 'standings_wins_losses', 'tournament_http']) expect(checks).toContain(c);
    expect((await checkParity(snapshot.docs, api, { tournaments: ['t2'] })).tournaments).toBe(1);
    // Without the dry-run rejects, the two rejected registrations show up as a count mismatch and as missing rows.
    expect((await checkParity(snapshot.docs, api)).mismatches.map((m) => m.check)).toEqual(['count_registrations', 'registration_fields', 'registration_fields']);
  });

  it('catches a corrupted registration, player or court, not only a missing one', async () => {
    const reg = snapshot.docs.find((d) => /^tournaments\/t1\/registrations\/[^/]+$/.test(d.path) && !rejected.has(d.path) && d.data);
    const player = snapshot.docs.find((d) => /^tournaments\/t1\/players\/[^/]+$/.test(d.path) && !rejected.has(d.path) && d.data);
    const court = snapshot.docs.find((d) => /^tournaments\/t1\/courts\/[^/]+$/.test(d.path) && !rejected.has(d.path) && d.data);
    expect(reg && player && court).toBeTruthy();
    const docs = snapshot.docs.map((d) =>
      d === reg ? { ...d, data: { ...d.data, playerId: 'someoneElse' } } : d === player ? { ...d, data: { ...d.data, lastName: 'Changed' } } : d === court ? { ...d, data: { ...d.data, name: 'Changed' } } : d,
    );
    const result = await checkParity(docs, api, { excludePaths: rejected });
    expect(result.mismatches.map((m) => m.check).sort()).toEqual(['court_name', 'player_name', 'registration_fields']);
  });

  it('pages list endpoints and stops on errors', async () => {
    expect((await listAll(api, '/tournaments/t1/players')).items).toHaveLength(5);
    expect((await listAll(api, '/tournaments/nope/players')).status).toBe(404);
  });

  it('derives the expected matches of a scope from the source documents', () => {
    const b = indexSnapshot(snapshot.docs).tournaments.get('t1')?.brackets.get('c1/_');
    const expected = expectedMatches(b as NonNullable<typeof b>);
    expect(expected.get('0')).toMatchObject({ p1: 'r1', p2: 'r2', status: 'completed', winnerId: 'r1' });
    expect(expected.get('1')).toEqual({ p1: 'r3', p2: null });
  });
});

describe('spot checks', () => {
  it('a migrated 6-digit PIN opens a volunteer session; a short PIN role stays disabled', async () => {
    const post = (role: string, pin: string): Promise<Response> =>
      fetch(`${server.url}/v1/public/volunteer-sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tournamentId: 't1', role, pin }) });
    expect((await post('scorekeeper', '111111')).status).toBe(201);
    expect((await post('checkin', '482100')).status).toBe(401);
  });

  it('the legacy organizer is an organizer of the tournament (membership, not users.role)', async () => {
    const res = await fetch(`${server.url}/__dev/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sub: 'uOrganizer', uid: 'uOrganizer' }) });
    const reader = httpApiReader(`${server.url}/v1`, ((await res.json()) as { accessToken: string }).accessToken);
    expect((await reader.get('/tournaments/t1/registrations')).status).toBe(200);
    expect((await reader.get('/tournaments/t2/registrations')).status).toBe(403);
  });
});
