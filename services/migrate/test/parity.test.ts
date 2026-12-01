// @vitest-environment node
// End-to-end over the in-process API (DDB 10.2 steps 4-9): transform the legacy fixture, load it, start the local
// API on that table and run the parity checker through the API's read paths. Also spot-checks a migrated volunteer
// PIN and the organizer's membership. With DDB_ENDPOINT set, the table lives in DynamoDB Local.
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createFakeDocumentClient } from '@courtmastr/ddb-local-fake';
import { formatCheckInDateKey } from '@courtmastr/domain';
import { connectDynamo, ensureTable, Table, TEST_SCRYPT_COST, type DocumentSender, type Item } from '@courtmastr/services-api';
import { createLocalRuntime, createRequestListener, listen, type RunningServer } from '../../api/dev/server';
import { LOCAL_DEV_SECRETS } from '../../api/src/secrets';
import { transform } from '../src/transform';
import { validate } from '../src/validate';
import { loadItems } from '../src/load';
import { checkParity, expectedMatches, httpApiReader, listAll, listedPersonsFromReport, rosterAliasesFromReport, type ApiReader } from '../src/parity';
import { buildReport } from '../src/report';
import { indexSnapshot } from '../src/transform/source-index';
import { fixtureSnapshot, mergeFixtureAuth, mergeFixtureDocs, OPTIONS } from './fixtures';
import { SNAPSHOT_FILES, writeJsonl, type Snapshot } from '../src/snapshot';
import { parseArgs } from '../cli/args';
import { runParity, startInProcessApi } from '../cli/parity-command';

/** The fixture without the documents that block an import (what an owner fixes before rehearsal 2), plus a merged duplicate player. */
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
  return { ...s, docs: [...s.docs.filter((d) => !BLOCKED.has(d.path)), ...mergeFixtureDocs()], auth: [...s.auth, ...mergeFixtureAuth()] };
};

let server: RunningServer;
let api: ApiReader;
let items: Item[];
let rejected: Set<string>;
let rosterAliases: Map<string, string>;
let client: DocumentSender;
let tableName: string;
const snapshot = cleanSnapshot();

beforeAll(async () => {
  const result = transform(snapshot, { ...OPTIONS, pinPepper: LOCAL_DEV_SECRETS.volunteerPinPepper });
  expect(validate(result, snapshot.docs).ok).toBe(true);
  items = result.items;
  rejected = new Set(result.rejects.map((r) => r.path));
  rosterAliases = rosterAliasesFromReport(JSON.parse(JSON.stringify(buildReport(result, snapshot.docs, validate(result, snapshot.docs), OPTIONS.runAt))));
  const endpoint = process.env.DDB_ENDPOINT;
  tableName = `cm-parity-${Math.random().toString(36).slice(2, 8)}`;
  client = endpoint ? connectDynamo({ endpoint }).client : createFakeDocumentClient();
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
    const result = await checkParity(snapshot.docs, api, { excludePaths: rejected, rosterAliases });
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
    expect((await checkParity(snapshot.docs, api, { rosterAliases })).mismatches.map((m) => m.check)).toEqual(['count_registrations', 'registration_fields', 'registration_fields']);
    // Without the merge aliases, the merged duplicate's folded row looks missing and its registration looks moved.
    expect((await checkParity(snapshot.docs, api, { excludePaths: rejected })).mismatches.map((m) => `${m.check}:${m.key}`)).toEqual(['count_players:t2', 'registration_fields:rB', 'player_name:gpB']);
  });

  it('catches a corrupted registration, player or court, not only a missing one', async () => {
    const reg = snapshot.docs.find((d) => /^tournaments\/t1\/registrations\/[^/]+$/.test(d.path) && !rejected.has(d.path) && d.data);
    const player = snapshot.docs.find((d) => /^tournaments\/t1\/players\/[^/]+$/.test(d.path) && !rejected.has(d.path) && d.data);
    const court = snapshot.docs.find((d) => /^tournaments\/t1\/courts\/[^/]+$/.test(d.path) && !rejected.has(d.path) && d.data);
    expect(reg && player && court).toBeTruthy();
    const docs = snapshot.docs.map((d) =>
      d === reg ? { ...d, data: { ...d.data, playerId: 'someoneElse' } } : d === player ? { ...d, data: { ...d.data, lastName: 'Changed' } } : d === court ? { ...d, data: { ...d.data, name: 'Changed' } } : d,
    );
    const result = await checkParity(docs, api, { excludePaths: rejected, rosterAliases });
    expect(result.mismatches.map((m) => m.check).sort()).toEqual(['court_name', 'player_name', 'registration_fields']);
  });

  it('compares people, attendance on the check-in day and revision 1 (spec 07 7a)', async () => {
    const clean = await checkParity(snapshot.docs, api, { excludePaths: rejected, rosterAliases });
    for (const c of ['player_person', 'person_one_name', 'attendance_people', 'revision_count', 'revision_one']) expect(clean.checksByName[c]).toBeGreaterThan(0);
    // A legacy check-in on today's date that the table does not hold.
    const today = formatCheckInDateKey(new Date(), 'America/New_York');
    const checkedIn = snapshot.docs.map((d) => (d.path === 'tournaments/t1/registrations/r1' ? { ...d, data: { ...d.data, dailyCheckIns: { [today]: { source: 'kiosk' } } } } : d));
    expect((await checkParity(checkedIn, api, { excludePaths: rejected, rosterAliases, tournaments: ['t1'] })).mismatches.map((m) => m.check)).toEqual(['attendance_people']);
    // Two roster rows on one person with different names, and a final match whose revision is missing.
    let shared = '';
    const tampered: ApiReader = {
      get: async (p) => {
        const res = await api.get(p);
        const body = res.body as { items?: Record<string, unknown>[] };
        if (p.startsWith('/tournaments/t1/players') && body.items && body.items.length > 1) {
          shared = String(body.items[0].globalPlayerId);
          body.items[1] = { ...body.items[1], globalPlayerId: shared };
        }
        if (p.endsWith('/revisions')) return { status: 200, body: { items: [] } };
        return res;
      },
    };
    const checks = (await checkParity(snapshot.docs, tampered, { excludePaths: rejected, rosterAliases, tournaments: ['t1'] })).mismatches.map((m) => m.check);
    expect(checks).toContain('person_one_name');
    expect(checks).toContain('revision_count');
    const listed = (await checkParity(snapshot.docs, tampered, { excludePaths: rejected, rosterAliases, tournaments: ['t1'], listedPersons: new Set([shared]) })).mismatches.map((m) => m.check);
    expect(listed).not.toContain('person_one_name');
    expect([...listedPersonsFromReport({ sections: { mergedPlayers: [{ survivorId: 'gpS' }], people: { possible_duplicate: [{ personId: 'gp_a', otherPersonId: 'gp_b' }] } } })]).toEqual(['gpS', 'gp_a', 'gp_b']);
  });

  it('reads each planned match back as its venue-day slot (spec 07 decision 4)', async () => {
    const clean = await checkParity(snapshot.docs, api, { excludePaths: rejected, rosterAliases, tournaments: ['t1'] });
    expect(clean.mismatches).toEqual([]);
    expect(clean.checksByName).toMatchObject({ venue_day_http: 1, venue_day_slot: 1 });
    // The legacy plan named another court: the slot read back differs.
    const moved = snapshot.docs.map((d) => (d.path === 'tournaments/t1/categories/c1/match_scores/0' ? { ...d, data: { ...d.data, plannedCourtId: 'court2' } } : d));
    expect((await checkParity(moved, api, { excludePaths: rejected, rosterAliases, tournaments: ['t1'] })).mismatches.map((m) => m.check)).toEqual(['venue_day_slot']);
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

describe('in-process parity (--table NAME --endpoint URL)', () => {
  it('starts the local API runtime over the loaded table and passes', async () => {
    const inProcess = await startInProcessApi({ tableName, client });
    try {
      const result = await checkParity(snapshot.docs, inProcess.reader, { excludePaths: rejected, rosterAliases });
      expect(result.mismatches).toEqual([]);
      expect(result.tournaments).toBe(2);
    } finally {
      await inProcess.close();
    }
  });

  it('refuses a non-local endpoint and a run with neither --api nor --table', async () => {
    await expect(startInProcessApi({ tableName: 't', endpoint: 'https://dynamodb.eu-west-1.amazonaws.com' })).rejects.toThrow('DynamoDB Local');
    await expect(startInProcessApi({ tableName: 't' })).rejects.toThrow('--endpoint is required');
    const dir = await mkdtemp(path.join(tmpdir(), 'cm-parity-'));
    await writeJsonl(path.join(dir, SNAPSHOT_FILES.docs), []);
    await expect(runParity(parseArgs(['parity', '--snapshot', dir]))).rejects.toThrow('--table NAME --endpoint URL');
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
