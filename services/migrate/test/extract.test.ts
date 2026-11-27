// @vitest-environment node
// Extract (DDB 10.2 step 3) against a fake Firestore REST / Auth / Storage server, plus the value codec and JSONL IO.
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { collectionPattern, extractSnapshot, listEmulatorAuthAccounts, listStorageObjects, readAuthExport, walkFirestore } from '../src/extract';
import { emulatorToken, FirestoreRest, FirestoreRestError, type FetchLike } from '../src/firestore/rest';
import { decodeFields, decodeValue, encodeFields, encodeValue, isoFromTimestamp } from '../src/firestore/values';
import { docId, parentDocPath, readJsonl, readSnapshot, SNAPSHOT_FILES, writeJsonl } from '../src/snapshot';

const PREFIX = 'projects/demo/databases/(default)/documents/';

/** In-memory Firestore: doc path -> fields (null = missing parent). */
const fakeFirestore = (docs: Record<string, Record<string, unknown> | null>, calls: string[] = []): FetchLike => {
  const paths = Object.keys(docs);
  return async (url, init) => {
    calls.push(`${init?.method ?? 'GET'} ${url}`);
    const u = new URL(url);
    const rel = decodeURIComponent(u.pathname.replace('/v1/projects/demo/databases/(default)/documents', '').replace(/^\//, ''));
    const reply = (body: unknown, status = 200): { ok: boolean; status: number; text(): Promise<string> } => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
    if (rel.endsWith(':listCollectionIds')) {
      const parent = rel.replace(/:listCollectionIds$/, '');
      const depth = parent ? parent.split('/').length : 0;
      const ids = new Set(paths.filter((p) => (parent ? p.startsWith(`${parent}/`) : true) && p.split('/').length >= depth + 2).map((p) => p.split('/')[depth]));
      // Two pages to exercise nextPageToken.
      const all = [...ids].sort();
      const body = JSON.parse(init?.body ?? '{}') as { pageToken?: string };
      return body.pageToken ? reply({ collectionIds: all.slice(1) }) : reply({ collectionIds: all.slice(0, 1), ...(all.length > 1 ? { nextPageToken: 'p2' } : {}) });
    }
    if (rel === ':commit') return reply({ writeResults: [] });
    const depth = rel.split('/').length;
    if (depth % 2 === 1) {
      const inColl = paths.filter((p) => p.startsWith(`${rel}/`) && p.split('/').length === depth + 1);
      return reply({
        documents: inColl.map((p) =>
          docs[p] === null ? { name: `${PREFIX}${p}` } : { name: `${PREFIX}${p}`, fields: encodeFields(docs[p] as Record<string, unknown>), createTime: '2026-05-01T00:00:00Z', updateTime: '2026-05-01T00:00:01.5Z' },
        ),
      });
    }
    const d = docs[rel];
    if (d === undefined || d === null) return reply({ error: { code: 404 } }, 404);
    return reply({ name: `${PREFIX}${rel}`, fields: encodeFields(d) });
  };
};

const DOCS = {
  'users/u1': { email: 'a@example.test', n: 1 },
  'tournaments/t1': null,
  'tournaments/t1/categories/c1': { name: 'Singles', at: '2026-05-01T10:00:00.000Z' },
  'tournaments/t1/categories/c1/match/0': { id: 0, opponent1: { id: 1 }, opponent2: null },
};

describe('Firestore REST client and walk', () => {
  it('walks every collection, subcollections of missing parents included', async () => {
    const client = new FirestoreRest({ host: 'http://fs', projectId: 'demo', token: emulatorToken, fetch: fakeFirestore(DOCS) });
    const seen = [];
    for await (const d of walkFirestore(client, { concurrency: 2 })) seen.push(d);
    expect(seen.map((d) => d.path).sort()).toEqual(Object.keys(DOCS).sort());
    expect(seen.find((d) => d.path === 'tournaments/t1')?.data).toBeNull();
    expect(seen.find((d) => d.path === 'tournaments/t1/categories/c1/match/0')?.data).toEqual({ id: 0, opponent1: { id: 1 }, opponent2: null });
  });

  it('gets, commits and maps names', async () => {
    const calls: string[] = [];
    const client = new FirestoreRest({ host: 'http://fs/', projectId: 'demo', token: async () => 'tok', fetch: fakeFirestore(DOCS, calls) });
    expect((await client.getDocument('users/u1'))?.data).toEqual({ email: 'a@example.test', n: 1 });
    expect(await client.getDocument('users/none')).toBeNull();
    await client.commit([{ delete: client.fullName('users/u1') }]);
    expect(calls.at(-1)).toContain(':commit');
    await expect(client.commit(Array.from({ length: 501 }, () => ({ delete: 'x' })))).rejects.toThrow('at most 500');
    expect(client.relativePath(`${PREFIX}a/b`)).toBe('a/b');
    expect(client.relativePath('a/b')).toBe('a/b');
    const failing = new FirestoreRest({ host: 'http://fs', projectId: 'demo', token: emulatorToken, fetch: async () => ({ ok: false, status: 403, text: async () => 'denied' }) });
    await expect(failing.getDocument('users/u1')).rejects.toBeInstanceOf(FirestoreRestError);
  });
});

describe('value codec', () => {
  it('decodes every REST value kind', () => {
    expect(
      decodeFields({
        s: { stringValue: 'x' },
        i: { integerValue: '42' },
        d: { doubleValue: 1.5 },
        b: { booleanValue: true },
        n: { nullValue: null },
        t: { timestampValue: '2026-05-01T10:00:00Z' },
        y: { bytesValue: 'AAE=' },
        r: { referenceValue: `${PREFIX}users/u1` },
        g: { geoPointValue: { latitude: 1, longitude: 2 } },
        a: { arrayValue: { values: [{ integerValue: '1' }] } },
        e: { arrayValue: {} },
        m: { mapValue: { fields: { k: { stringValue: 'v' } } } },
        z: {},
      }),
    ).toEqual({ s: 'x', i: 42, d: 1.5, b: true, n: null, t: '2026-05-01T10:00:00.000Z', y: { $bytes: 'AAE=' }, r: { $ref: 'users/u1' }, g: { latitude: 1, longitude: 2 }, a: [1], e: [], m: { k: 'v' }, z: null });
    expect(isoFromTimestamp('2026-05-01T10:00:00.123456Z')).toBe('2026-05-01T10:00:00.123Z');
    // Beyond Number.MAX_SAFE_INTEGER the decimal string is kept, so no precision is lost silently.
    expect(decodeValue({ integerValue: '9007199254740993' })).toBe('9007199254740993');
  });

  it('encodes JSON back, turning ISO-with-ms strings into timestamps', () => {
    expect(encodeValue('2026-05-01T10:00:00.000Z')).toEqual({ timestampValue: '2026-05-01T10:00:00.000Z' });
    expect(encodeValue('2026-05-01')).toEqual({ stringValue: '2026-05-01' });
    expect(encodeValue(3)).toEqual({ integerValue: '3' });
    expect(encodeValue(3.5)).toEqual({ doubleValue: 3.5 });
    expect(encodeValue(undefined)).toEqual({ nullValue: null });
    expect(encodeValue(false)).toEqual({ booleanValue: false });
    expect(encodeValue([{ a: 1 }])).toEqual({ arrayValue: { values: [{ mapValue: { fields: { a: { integerValue: '1' } } } }] } });
    expect(encodeValue(Symbol.for('x') as unknown)).toEqual({ stringValue: 'Symbol(x)' });
    expect(encodeFields({ a: undefined, b: 1 })).toEqual({ b: { integerValue: '1' } });
  });
});

describe('auth and storage listing', () => {
  it('pages accounts:batchGet and drops password hashes', async () => {
    const pages = [
      { users: [{ localId: 'u1', email: 'a@example.test', passwordHash: 'SECRET', salt: 'S', emailVerified: true, displayName: 'A', createdAt: '1', lastLoginAt: '2', providerUserInfo: [{ providerId: 'password', email: 'a@example.test', rawId: 'x' }] }], nextPageToken: 'n' },
      { users: [{ localId: 'u2', disabled: true, phoneNumber: '+1555' }], nextPageToken: 'n2' },
      { users: [] },
    ];
    let i = 0;
    const accounts = await listEmulatorAuthAccounts({ emulatorHost: 'http://auth/', projectId: 'demo', fetch: async () => ({ ok: true, status: 200, text: async () => JSON.stringify(pages[i++]) }) });
    expect(accounts).toEqual([
      { localId: 'u1', email: 'a@example.test', emailVerified: true, displayName: 'A', createdAt: '1', lastLoginAt: '2', providerUserInfo: [{ providerId: 'password', email: 'a@example.test' }] },
      { localId: 'u2', phoneNumber: '+1555', disabled: true, providerUserInfo: [] },
    ]);
    expect(JSON.stringify(accounts)).not.toContain('SECRET');
    await expect(listEmulatorAuthAccounts({ emulatorHost: 'http://auth', projectId: 'demo', fetch: async () => ({ ok: false, status: 501, text: async () => '' }) })).rejects.toThrow('HTTP 501');
    expect(readAuthExport(JSON.stringify({ users: [{ localId: 'u3', passwordHash: 'X' }] }))).toEqual([{ localId: 'u3', providerUserInfo: [] }]);
    expect(readAuthExport('{}')).toEqual([]);
    const claims = readAuthExport(JSON.stringify({ users: [{ localId: 'a', customAttributes: '{"admin":true,"x":1}' }, { localId: 'b', customAttributes: '{"role":"organizer"}' }, { localId: 'c', customAttributes: 'not json' }] }));
    expect(claims.map((a) => a.claimRole)).toEqual(['admin', 'organizer', undefined]);
    expect(claims[0]).not.toHaveProperty('customAttributes');
  });

  it('pages a bucket listing; a missing bucket is empty', async () => {
    const pages = [{ items: [{ name: 'a.png', size: '3', contentType: 'image/png', md5Hash: 'm' }], nextPageToken: 'p' }, { items: [{ name: 'b' }] }];
    let i = 0;
    const objects = await listStorageObjects({ host: 'http://gcs', bucket: 'b1', token: emulatorToken, fetch: async () => ({ ok: true, status: 200, text: async () => JSON.stringify(pages[i++]) }) });
    expect(objects).toEqual([
      { bucket: 'b1', name: 'a.png', size: 3, contentType: 'image/png', md5Hash: 'm' },
      { bucket: 'b1', name: 'b', size: 0 },
    ]);
    expect(await listStorageObjects({ host: 'http://gcs', bucket: 'b1', token: emulatorToken, fetch: async () => ({ ok: false, status: 404, text: async () => '' }) })).toEqual([]);
    await expect(listStorageObjects({ host: 'http://gcs', bucket: 'b1', token: emulatorToken, fetch: async () => ({ ok: false, status: 500, text: async () => '' }) })).rejects.toThrow('HTTP 500');
  });
});

describe('snapshot files', () => {
  it('writes and reads a snapshot directory', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'cm-extract-'));
    const client = new FirestoreRest({ host: 'http://fs', projectId: 'demo', token: emulatorToken, fetch: fakeFirestore(DOCS) });
    const stats = await extractSnapshot({ client, outDir: dir, auth: [{ localId: 'u1' }], storage: [{ bucket: 'b', name: 'x', size: 1 }], source: 'test', now: '2026-05-01T00:00:00.000Z' });
    expect(stats).toMatchObject({ documents: 4, missingParents: 1 });
    expect(stats.collections['tournaments/*/categories/*/match/*']).toBe(1);
    const snapshot = await readSnapshot(dir);
    expect(snapshot.docs).toHaveLength(4);
    expect(snapshot.auth).toEqual([{ localId: 'u1' }]);
    expect(JSON.parse(await readFile(path.join(dir, SNAPSHOT_FILES.manifest), 'utf8'))).toMatchObject({ source: 'test', authAccounts: 1, storageObjects: 1 });
    const only = await mkdtemp(path.join(tmpdir(), 'cm-extract-'));
    await writeFile(path.join(only, SNAPSHOT_FILES.docs), '{"path":"a/b","data":{}}\n\n');
    expect(await readSnapshot(only)).toEqual({ docs: [{ path: 'a/b', data: {} }], auth: [], storage: [] });
  });

  it('streams large JSONL files without listener build-up', async () => {
    const file = path.join(await mkdtemp(path.join(tmpdir(), 'cm-jsonl-')), 'big.jsonl');
    const rows = Array.from({ length: 20_000 }, (_, i) => ({ i, pad: 'x'.repeat(64) }));
    expect(await writeJsonl(file, rows)).toBe(20_000);
    let n = 0;
    for await (const _row of readJsonl(file)) n += 1;
    expect(n).toBe(20_000);
  });

  it('path helpers', () => {
    expect(collectionPattern('tournaments/t1/categories/c1')).toBe('tournaments/*/categories/*');
    expect(docId('a/b/c/d')).toBe('d');
    expect(parentDocPath('a/b/c/d')).toBe('a/b');
    expect(parentDocPath('a/b')).toBeNull();
  });
});
