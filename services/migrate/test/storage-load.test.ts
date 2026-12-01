// @vitest-environment node
// Storage copy plan and executor IO, the conditional loader (fake, or DynamoDB Local with DDB_ENDPOINT), ImportTable
// files, the Cognito export and the reverse delta.
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { createFakeDocumentClient } from '@courtmastr/ddb-local-fake';
import { connectDynamo, ensureTable, keys, scopeOf, bracketKeys, Table, type Item } from '@courtmastr/services-api';
import { buildStorageManifest, copyObjects, mapStoragePath, rewriteAssetUrl, storagePathOfUrl, type ManifestEntry, type UrlRewrite } from '../src/storage';
import { directorySink, gcsSource, s3Sink } from '../src/storage-io';
import { assertLoadTarget, diffItems, loadItems, readCheckpoint, writeCheckpoint } from '../src/load';
import { importParts, marshallItem, marshallValue } from '../src/ddb-json';
import { buildCognitoExport, COGNITO_CSV_HEADER } from '../src/cognito';
import { buildReverseDelta, fieldSegment, toCommitBatches } from '../src/reverse-delta';
import { transform } from '../src/transform';
import { fixtureAuth, fixtureSnapshot, fixtureStorage, OPTIONS } from './fixtures';

describe('storage plan', () => {
  it('maps Firebase paths to the S3 upload layout', () => {
    expect(mapStoragePath('tournaments/t1/branding/logo.png')).toEqual({ key: 'branding/tournaments/t1/logo.png', visibility: 'public' });
    expect(mapStoragePath('orgs/o1/banner.jpg')).toEqual({ key: 'branding/orgs/o1/banner.jpg', visibility: 'public' });
    expect(mapStoragePath('bug-reports/u1/s.png')).toEqual({ key: 'bug-screenshots/u1/s.png', visibility: 'private' });
    expect(mapStoragePath('public-snapshots/t1.json')).toBe('regenerated');
    expect(mapStoragePath('tournaments/t1/other/x')).toBeNull();
    expect(mapStoragePath('orgs/../x')).toBeNull();
    expect(mapStoragePath('a b/c')).toBeNull();
  });

  it('locates storage objects in download, emulator, GCS and gs:// URLs', () => {
    expect(storagePathOfUrl('https://firebasestorage.googleapis.com/v0/b/bk/o/orgs%2Fo1%2Fl.png?alt=media')).toEqual({ bucket: 'bk', name: 'orgs/o1/l.png' });
    expect(storagePathOfUrl('http://127.0.0.1:9199/v0/b/bk/o/a%2Fb')).toEqual({ bucket: 'bk', name: 'a/b' });
    expect(storagePathOfUrl('https://storage.googleapis.com/bk/orgs/o1/l%20x.png')).toEqual({ bucket: 'bk', name: 'orgs/o1/l x.png' });
    expect(storagePathOfUrl('gs://bk/orgs/o1/l.png')).toEqual({ bucket: 'bk', name: 'orgs/o1/l.png' });
    expect(storagePathOfUrl('https://storage.googleapis.com/bk')).toBeNull();
    expect(storagePathOfUrl('not a url')).toBeNull();
    expect(storagePathOfUrl('https://example.test/x.png')).toBeNull();
  });

  it('rewrites only public Firebase URLs', () => {
    const rewrites: UrlRewrite[] = [];
    expect(rewriteAssetUrl('gs://bk/orgs/o1/l.png', 'https://cdn.test/', 'organizations/o1', rewrites)).toEqual({ url: 'https://cdn.test/branding/orgs/o1/l.png', key: 'branding/orgs/o1/l.png' });
    expect(rewriteAssetUrl('gs://bk/bug-reports/u/s.png', 'https://cdn.test', 'x', rewrites)).toEqual({ url: 'gs://bk/bug-reports/u/s.png' });
    expect(rewriteAssetUrl('https://example.test/x.png', 'https://cdn.test', 'x', rewrites)).toEqual({ url: 'https://example.test/x.png' });
    expect(rewrites).toHaveLength(1);
  });

  it('copies planned objects; dry run counts; reruns skip existing; failures are reported', async () => {
    const manifest = buildStorageManifest(fixtureStorage());
    const written = new Map<string, Uint8Array>();
    const io = {
      source: { read: async (e: ManifestEntry): Promise<Uint8Array> => (e.name.includes('orgs') ? Promise.reject(new Error('gone')) : new Uint8Array(e.bytes)) },
      sink: { exists: async (k: string, n: number): Promise<boolean> => written.get(k)?.byteLength === n, write: async (k: string, b: Uint8Array): Promise<void> => void written.set(k, b) },
    };
    expect(await copyObjects(manifest, io, { execute: false })).toMatchObject({ planned: 3, copied: 0, bytes: 170, skippedNotCopied: 2 });
    const first = await copyObjects(manifest, io, { execute: true });
    expect(first).toMatchObject({ copied: 2, failed: [{ source: 'gs://legacy-bucket/orgs/org1/logo.png', error: 'gone' }] });
    expect(await copyObjects(manifest, io, { execute: true })).toMatchObject({ copied: 0, skippedExisting: 2 });
  });

  it('IO: GCS media reads, directory and S3 sinks', async () => {
    const urls: string[] = [];
    const source = gcsSource({ host: 'http://gcs/', token: async () => 'tok', fetch: async (url) => (urls.push(url), { ok: !url.includes('missing'), status: url.includes('missing') ? 404 : 200, arrayBuffer: async () => new Uint8Array([1, 2]).buffer }) });
    const entry: ManifestEntry = { source: 'gs://b/a b', bucket: 'b', name: 'a b', action: 'copy', key: 'k', bytes: 2 };
    expect([...(await source.read(entry))]).toEqual([1, 2]);
    expect(urls[0]).toBe('http://gcs/storage/v1/b/b/o/a%20b?alt=media');
    await expect(source.read({ ...entry, name: 'missing' })).rejects.toThrow('HTTP 404');

    const dir = await mkdtemp(path.join(tmpdir(), 'cm-sink-'));
    const sink = directorySink(dir);
    expect(await sink.exists('x/y.bin', 2)).toBe(false);
    await sink.write('x/y.bin', new Uint8Array([1, 2]), undefined, 'public');
    expect(await sink.exists('x/y.bin', 2)).toBe(true);
    expect([...(await readFile(path.join(dir, 'x/y.bin')))]).toEqual([1, 2]);

    const sent: { name: string; input: Record<string, unknown> }[] = [];
    const s3 = s3Sink(
      {
        send: async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
          sent.push({ name: cmd.constructor.name, input: cmd.input });
          if (cmd.constructor.name === 'HeadObjectCommand') {
            if (cmd.input.Key === 'none') throw Object.assign(new Error('nf'), { name: 'NotFound' });
            if (cmd.input.Key === 'boom') throw Object.assign(new Error('denied'), { name: 'AccessDenied' });
            return { ContentLength: 2 };
          }
          return {};
        },
      } as never,
      'assets',
    );
    expect(await s3.exists('k', 2)).toBe(true);
    expect(await s3.exists('none', 2)).toBe(false);
    await expect(s3.exists('boom', 2)).rejects.toThrow('denied');
    await s3.write('k', new Uint8Array([1]), 'image/png', 'public');
    await s3.write('p', new Uint8Array([1]), undefined, 'private');
    expect(sent.filter((s) => s.name === 'PutObjectCommand').map((s) => s.input.CacheControl)).toEqual(['public, max-age=31536000, immutable', 'private, no-store']);
  });
});

describe('loader', () => {
  const endpoint = process.env.DDB_ENDPOINT;
  const tableFor = async (): Promise<Table> => {
    const name = `cm-migrate-${Math.random().toString(36).slice(2, 8)}`;
    const client = endpoint ? connectDynamo({ endpoint }).client : createFakeDocumentClient();
    await ensureTable(client, name);
    return new Table(client, name);
  };
  const items: Item[] = [
    { PK: 'A', SK: '1', type: 'X', n: 1, nested: { b: 1, a: [1, 2] } },
    { PK: 'A', SK: '2', type: 'X', n: 2 },
    { PK: 'B', SK: '1', type: 'X', n: 3 },
  ];

  it('dry run writes nothing', async () => {
    const table = await tableFor();
    expect(await loadItems(table, items, { execute: false })).toMatchObject({ dryRun: true, total: 3, written: 0 });
    expect(await table.get({ PK: 'A', SK: '1' })).toBeUndefined();
  });

  it('writes conditionally; a rerun is unchanged; a differing item is a conflict and is never overwritten', async () => {
    const table = await tableFor();
    const checkpoints: number[] = [];
    expect(await loadItems(table, items, { execute: true, concurrency: 2, chunkSize: 2, onCheckpoint: async (n) => void checkpoints.push(n) })).toMatchObject({ written: 3, unchanged: 0, conflicts: [] });
    expect(checkpoints).toEqual([2, 3]);
    expect(await loadItems(table, items, { execute: true })).toMatchObject({ written: 0, unchanged: 3 });
    const changed = [{ ...items[0], n: 9 }];
    const summary = await loadItems(table, changed, { execute: true });
    expect(summary.conflicts).toEqual([{ key: 'A|1', fields: ['n'] }]);
    expect((await table.get({ PK: 'A', SK: '1' }))?.n).toBe(1);
    expect(await loadItems(table, items, { execute: true, startAt: 3 })).toMatchObject({ written: 0, unchanged: 0, resumedFrom: 3 });
  });

  it('reports failures and keeps the checkpoint', async () => {
    const table = new Table({ send: async () => Promise.reject(new Error('throttled')) }, 't');
    const checkpoints: number[] = [];
    const summary = await loadItems(table, items, { execute: true, onCheckpoint: async (n) => void checkpoints.push(n) });
    expect(summary.failed).toHaveLength(3);
    expect(checkpoints).toEqual([]);
  });

  it('loads the whole fixture transform into a table', async () => {
    const table = await tableFor();
    const result = transform(fixtureSnapshot(), OPTIONS);
    const summary = await loadItems(table, result.items, { execute: true });
    expect(summary).toMatchObject({ written: result.items.length, conflicts: [], failed: [] });
    expect(await table.get(keys.tournament('t1'))).toMatchObject({ slug: 'spring-open' });
    expect(await table.get(bracketKeys.matchState('t1', scopeOf('c1'), '1'))).toMatchObject({ status: 'walkover' });
  });

  it('checkpoints are bound to one items file and count', async () => {
    const file = path.join(await mkdtemp(path.join(tmpdir(), 'cm-ckpt-')), 'ckpt.json');
    expect(await readCheckpoint(file, 'items.jsonl', 3)).toBe(0);
    await writeCheckpoint(file, 'items.jsonl', 3, 2);
    expect(await readCheckpoint(file, 'items.jsonl', 3)).toBe(2);
    expect(await readCheckpoint(file, 'other.jsonl', 3)).toBe(0);
    expect(await readCheckpoint(path.dirname(file), 'items.jsonl', 3).catch(() => 'error')).toBe('error');
  });

  it('diffs items independent of key order', () => {
    expect(diffItems({ a: { x: 1, y: 2 }, s: new Set([2, 1]) as never }, { a: { y: 2, x: 1 }, s: new Set([1, 2]) as never })).toEqual([]);
    expect(diffItems({ a: 1 }, { b: 1 })).toEqual(['a', 'b']);
  });
});

describe('ImportTable files', () => {
  it('marshalls DynamoDB JSON and writes gzip NDJSON parts', () => {
    expect(marshallItem({ s: 'x', n: 1.5, b: false, z: null, l: [1, undefined, 'a'], m: { k: 'v' }, u: undefined })).toEqual({
      s: { S: 'x' },
      n: { N: '1.5' },
      b: { BOOL: false },
      z: { NULL: true },
      l: { L: [{ N: '1' }, { S: 'a' }] },
      m: { M: { k: { S: 'v' } } },
    });
    expect(() => marshallValue(Number.NaN)).toThrow('non-finite');
    expect(() => marshallValue(() => 1)).toThrow('cannot marshall function');
    const parts = importParts([{ PK: 'A', SK: '1' }, { PK: 'A', SK: '2' }, { PK: 'B', SK: '1' }], 2);
    expect(parts).toHaveLength(2);
    expect(gunzipSync(parts[0]).toString('utf8').trim().split('\n').map((l) => JSON.parse(l))).toEqual([{ Item: { PK: { S: 'A' }, SK: { S: '1' } } }, { Item: { PK: { S: 'A' }, SK: { S: '2' } } }]);
  });
});

describe('Cognito export (O7, O16)', () => {
  const exp = buildCognitoExport(fixtureAuth(), { approvedAdmins: ['uAdmin', 'uOrganizer', 'uNobody'], now: '2026-06-01T00:00:00.000Z' });

  it('imports Google-only accounts with custom:uid; password users migrate lazily; never a password', () => {
    expect(exp.counts).toEqual({ import_google: 1, import_password_straggler: 0, lazy_password: 2, skip_disabled: 1, skip_no_email: 1, skip_duplicate_email: 2, skip_unsupported_provider: 1 });
    const lines = exp.csv.trim().split('\n');
    expect(lines[0]).toBe(COGNITO_CSV_HEADER.join(','));
    expect(lines).toHaveLength(2);
    const row = Object.fromEntries(COGNITO_CSV_HEADER.map((h, i) => [h, lines[1].split(',')[i]]));
    expect(row).toMatchObject({ email: 'olly@example.test', email_verified: 'true', 'custom:uid': 'uOrganizer', 'cognito:username': 'olly@example.test', 'cognito:mfa_enabled': 'false', updated_at: '1780272000' });
    expect(exp.csv.toLowerCase()).not.toContain('password');
  });

  it('plans the O6 admin group from the approved list only', () => {
    expect(exp.adminGroup).toEqual([
      { uid: 'uAdmin', email: 'ada.admin@example.test', status: 'not_imported_yet' },
      { uid: 'uOrganizer', email: 'olly@example.test', status: 'add' },
      { uid: 'uNobody', status: 'missing_account' },
    ]);
  });

  it('imports password stragglers on request, quoting CSV cells', () => {
    const late = buildCognitoExport([{ localId: 'u1', email: 'x@example.test', displayName: 'Doe, "J"', providerUserInfo: [{ providerId: 'password' }] }], { includePasswordUsers: true });
    expect(late.counts.import_password_straggler).toBe(1);
    expect(late.csv).toContain('"Doe, ""J"""');
    expect(late.csv).toContain(',false,');
    expect(buildCognitoExport([]).adminGroup).toEqual([]);
  });
});

describe('reverse delta (O10)', () => {
  const cut = '2026-06-01T00:00:00.000Z';
  const after = '2026-06-01T01:00:00.000Z';
  const scope = scopeOf('c1');
  const items: Item[] = [
    { ...keys.tournament('t1'), type: 'Tournament', id: 't1', name: 'Spring', status: 'completed', updatedAt: after },
    { ...keys.tournament('t0'), type: 'Tournament', id: 't0', name: 'Old', updatedAt: '2026-05-01T00:00:00.000Z' },
    { ...keys.category('t1', 'c1'), type: 'Category', id: 'c1', tournamentId: 't1', name: 'S', status: 'completed', updatedAt: after },
    { ...keys.registration('t1', 'r1'), type: 'Registration', id: 'r1', tournamentId: 't1', status: 'withdrawn', updatedAt: after },
    { PK: 'TOURN#t1', SK: 'REGLINK#r2#p2', type: 'RegLink', tournamentId: 't1', registrationId: 'r2', playerId: 'p2' },
    { ...keys.attendance('t1', '2026-06-01', 'gp2'), type: 'Attendance', tournamentId: 't1', personId: 'gp2', playerId: 'p2', dateKey: '2026-06-01', disposition: 'present', updatedAt: after },
    // Doubles: one partner present, the other absent; not checked in.
    { PK: 'TOURN#t1', SK: 'REGLINK#r5#p5', type: 'RegLink', tournamentId: 't1', registrationId: 'r5', playerId: 'p5' },
    { PK: 'TOURN#t1', SK: 'REGLINK#r5#p6', type: 'RegLink', tournamentId: 't1', registrationId: 'r5', playerId: 'p6' },
    { ...keys.attendance('t1', '2026-06-01', 'gp5'), type: 'Attendance', tournamentId: 't1', personId: 'gp5', playerId: 'p5', dateKey: '2026-06-01', disposition: 'present', source: 'kiosk', updatedAt: after },
    { ...keys.attendance('t1', '2026-06-01', 'gp6'), type: 'Attendance', tournamentId: 't1', personId: 'gp6', playerId: 'p6', dateKey: '2026-06-01', disposition: 'absent', updatedAt: after },
    { ...keys.resultRevision('t1', 'm1', 2), type: 'ResultRevision', tournamentId: 't1', number: 2, recordedAt: after, createdAt: after },
    { ...keys.court('t1', 'k1'), type: 'Court', id: 'k1', tournamentId: 't1', name: 'Court 1', number: 1, status: 'in_use', currentMatch: { scope, matchId: 'm1' }, updatedAt: after },
    { ...keys.court('t1', 'k2'), type: 'Court', id: 'k2', tournamentId: 't1', status: 'available', createdAt: after },
    { ...keys.matchRef('t1', 'm1'), type: 'MatchRef', scope, bracketMatchId: '4' },
    { ...bracketKeys.matchState('t1', scope, '4'), type: 'MatchState', tournamentId: 't1', scope, bracketMatchId: '4', status: 'completed', winnerId: 'r1', scores: [{ score1: 21, score2: 3 }], updatedAt: after },
    { ...bracketKeys.matchState('t1', scopeOf('c1', 'L1'), '0'), type: 'MatchState', tournamentId: 't1', scope: scopeOf('c1', 'L1'), bracketMatchId: '0', status: 'ready', updatedAt: after },
    { ...bracketKeys.meta('t1', scope), type: 'BracketScope', tournamentId: 't1', scope, updatedAt: after },
    { ...bracketKeys.record('t1', scope, 'match', 4), type: 'BracketRecord', scope, table: 'match', data: { id: 4, status: 4 } },
    { ...bracketKeys.record('t1', scopeOf('c2'), 'match', 0), type: 'BracketRecord', scope: scopeOf('c2'), table: 'match', data: { id: 0 } },
    { PK: 'USER#u1', SK: 'NOTIF#x', type: 'Notification', createdAt: after },
    { PK: 'X', SK: 'Y', type: 'NoTime' },
  ];
  const plan = buildReverseDelta(items, cut);

  it('carries changed operational items back in the legacy shape', () => {
    const byPath = new Map(plan.writes.map((w) => [w.path, w]));
    expect(byPath.get('tournaments/t1')?.data).toMatchObject({ name: 'Spring', status: 'completed', description: null });
    expect(byPath.has('tournaments/t0')).toBe(false);
    expect(byPath.get('tournaments/t1/categories/c1')?.mask).toContain('status');
    expect(byPath.get('tournaments/t1/registrations/r1')?.data.status).toBe('withdrawn');
    expect(byPath.get('tournaments/t1/registrations/r2')).toMatchObject({ mask: ['dailyCheckIns.`2026-06-01`', 'isCheckedIn', 'status', 'checkedInAt'], data: { status: 'checked_in', dailyCheckIns: { '2026-06-01': { presence: { p2: true }, source: 'admin' } } } });
    expect(byPath.get('tournaments/t1/registrations/r5')).toMatchObject({ mask: ['dailyCheckIns.`2026-06-01`', 'isCheckedIn'], data: { isCheckedIn: false, dailyCheckIns: { '2026-06-01': { presence: { p5: true, p6: false } } } } });
    expect(plan.writes.filter((w) => w.path === 'tournaments/t1/registrations/r5')).toHaveLength(1);
    expect(byPath.get('tournaments/t1/courts/k1')?.data).toMatchObject({ status: 'in_use', currentMatchId: '4' });
    expect(byPath.get('tournaments/t1/courts/k2')?.data).toMatchObject({ currentMatchId: null, name: null });
    expect(byPath.get('tournaments/t1/categories/c1/match_scores/4')?.data).toMatchObject({ status: 'completed', winnerId: 'r1' });
    expect(byPath.has('tournaments/t1/categories/c1/levels/L1/match_scores/0')).toBe(true);
    expect(byPath.get('tournaments/t1/categories/c1/match/4')).toMatchObject({ data: { id: 4, status: 4 } });
    expect(byPath.get('tournaments/t1/categories/c1/match/4')?.mask).toBeUndefined();
    expect(byPath.has('tournaments/t1/categories/c2/match/0')).toBe(false);
    expect(plan.skipped).toEqual({ Notification: 1, ResultRevision: 1 });
  });

  it('writes walk-ins created after the cutover in full and keeps the legacy checked_in status', () => {
    const extra: Item[] = [
      { ...keys.registration('t1', 'r9'), type: 'Registration', id: 'r9', tournamentId: 't1', categoryId: 'c1', participantType: 'player', playerId: 'p9', status: 'pending', registeredBy: 'sub:u1', registeredAt: after, createdAt: after },
      { ...keys.registration('t1', 'r3'), type: 'Registration', id: 'r3', tournamentId: 't1', categoryId: 'c1', playerId: 'p3', status: 'approved', paymentStatus: 'paid', createdAt: '2026-05-01T00:00:00.000Z', updatedAt: after },
      { PK: 'TOURN#t1', SK: 'REGLINK#r3#p3', type: 'RegLink', tournamentId: 't1', registrationId: 'r3', playerId: 'p3' },
      { ...keys.attendance('t1', '2026-05-01', 'gp3'), type: 'Attendance', tournamentId: 't1', personId: 'gp3', playerId: 'p3', dateKey: '2026-05-01', disposition: 'present', updatedAt: '2026-05-01T10:00:00.000Z' },
      { ...keys.player('t1', 'p9'), type: 'TournamentPlayer', id: 'p9', tournamentId: 't1', firstName: 'Walk', lastName: 'Ín', createdAt: after, updatedAt: after },
      { ...keys.playerContact('t1', 'p9'), type: 'TournamentPlayerContact', email: 'walk.in@example.test' },
    ];
    const byPath = new Map(buildReverseDelta(extra, cut).writes.map((w) => [w.path, w]));
    const walkIn = byPath.get('tournaments/t1/registrations/r9');
    expect(walkIn?.data).toMatchObject({ categoryId: 'c1', participantType: 'player', playerId: 'p9', status: 'pending', registeredAt: after, createdAt: after });
    expect(walkIn?.mask).toEqual(expect.arrayContaining(['categoryId', 'playerId', 'createdAt']));
    const updated = byPath.get('tournaments/t1/registrations/r3');
    expect(updated?.data).toMatchObject({ status: 'checked_in', paymentStatus: 'paid' });
    expect(updated?.mask).not.toContain('categoryId');
    expect(byPath.get('tournaments/t1/players/p9')?.data).toMatchObject({ firstName: 'Walk', lastName: 'Ín', email: 'walk.in@example.test', phone: null, createdAt: after });
  });

  it('builds commit batches with update masks', () => {
    const batches = toCommitBatches(plan.writes, (p) => `projects/x/databases/(default)/documents/${p}`, 4);
    expect(batches.map((b) => b.length)).toEqual([4, 4, 2]);
    expect(batches.flat().find((w) => w.update?.name.endsWith('/registrations/r2'))?.updateMask?.fieldPaths[0]).toBe('dailyCheckIns.`2026-06-01`');
    expect(batches.flat().find((w) => w.update?.name.endsWith('/match/4'))?.updateMask).toBeUndefined();
  });

  it('quotes field segments and rejects a bad cutover', () => {
    expect(fieldSegment('status')).toBe('status');
    expect(fieldSegment('a`b\\c')).toBe('`a\\`b\\\\c`');
    expect(() => buildReverseDelta([], 'yesterday')).toThrow('invalid cutover');
    expect(buildReverseDelta([{ ...bracketKeys.matchState('t1', 'S#_#_', '1'), type: 'MatchState', tournamentId: 't1', scope: 'S#_#_', bracketMatchId: '1', updatedAt: after }], cut).writes[0].path).toBe('tournaments/t1/match_scores/1');
  });
});

describe('load --execute target guard', () => {
  it('allows DynamoDB Local and refuses a remote endpoint', () => {
    expect(() => assertLoadTarget('anything', { endpoint: 'http://localhost:8000' })).not.toThrow();
    expect(() => assertLoadTarget('anything', { endpoint: 'https://dynamodb.us-east-1.amazonaws.com' })).toThrow(/DynamoDB Local/);
  });

  it('needs the environment named for a real table, and the table must belong to it', () => {
    expect(() => assertLoadTarget('courtmastr-staging', {})).toThrow(/--env staging/);
    expect(() => assertLoadTarget('courtmastr-staging', { env: 'staging' })).not.toThrow();
    expect(() => assertLoadTarget('courtmastr-prod', { env: 'staging' })).toThrow(/not courtmastr-staging/);
    expect(() => assertLoadTarget('courtmastr-prod', { confirmEnv: 'prod' })).not.toThrow();
    expect(() => assertLoadTarget('courtmastr-shadow-2026-12-01', { confirmEnv: 'shadow' })).not.toThrow();
    expect(() => assertLoadTarget('courtmastr-staging', { env: 'staging', confirmEnv: 'prod' })).toThrow(/disagree/);
  });
});
