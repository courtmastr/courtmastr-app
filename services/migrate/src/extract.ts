// Extract (DDB 10.2 step 3): pages every collection and subcollection, recursively from the root, into the NDJSON
// snapshot. Nothing is filtered here: the transform decides what maps where, and the report lists any path it does
// not know (so a collection nobody modelled cannot disappear silently). Read-only on Firebase.
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import type { FetchLike, FirestoreRest } from './firestore/rest';
import { SNAPSHOT_FILES, writeJsonl, type AuthAccount, type SourceDoc, type StorageObject } from './snapshot';

export interface ExtractStats {
  readonly documents: number;
  readonly missingParents: number;
  readonly collections: Record<string, number>;
}

/** Collection pattern of a document path: ids replaced by `*` (`tournaments/*\/categories/*\/match/*`). */
export const collectionPattern = (docPath: string): string =>
  docPath
    .split('/')
    .map((part, index) => (index % 2 === 1 ? '*' : part))
    .join('/');

type Limiter = <T>(task: () => Promise<T>) => Promise<T>;

/** Runs at most `limit` tasks at once; the others wait their turn in FIFO order. A finishing task hands its slot on. */
const createLimiter = (limit: number): Limiter => {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active < limit) active += 1;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active -= 1;
    }
  };
};

/**
 * Walk of every collection, level by level in queue order. Every REST call of the walk (a collection's document
 * pages, each document's listCollectionIds) goes through one limiter, so at most `concurrency` calls are in flight
 * in total, however many documents a collection holds. A task holds one slot and its pages run one after another;
 * no task waits for a slot while holding one, so the limiter cannot deadlock. Documents are yielded in listing
 * order per collection, collections in queue order.
 */
export async function* walkFirestore(client: FirestoreRest, options: { concurrency?: number } = {}): AsyncGenerator<SourceDoc> {
  const concurrency = Math.max(1, options.concurrency ?? 8);
  const limit = createLimiter(concurrency);
  const queue: string[] = await limit(() => client.listCollectionIds());
  while (queue.length > 0) {
    const batch = queue.splice(0, concurrency);
    const results = await Promise.all(
      batch.map(async (collectionPath) => {
        const docs = await limit(async () => {
          const listed: SourceDoc[] = [];
          for await (const doc of client.listDocuments(collectionPath)) listed.push(doc);
          return listed;
        });
        const children = await Promise.all(docs.map((doc) => limit(async () => (await client.listCollectionIds(doc.path)).map((c) => `${doc.path}/${c}`))));
        return { docs, children: children.flat() };
      }),
    );
    for (const { docs, children } of results) {
      for (const doc of docs) yield doc;
      queue.push(...children);
    }
  }
}

export interface AuthSourceOptions {
  /** Auth emulator host, e.g. http://127.0.0.1:9099 (uses `Bearer owner`). */
  readonly emulatorHost: string;
  readonly projectId: string;
  readonly fetch?: FetchLike;
}

/**
 * Every Firebase Auth account through `accounts:batchGet` (what firebase-admin listUsers calls): the Auth emulator
 * with `Bearer owner`, or production with an access token of an account allowed to list users. For production the
 * usual path is `firebase auth:export --format=json` instead (see readAuthExport).
 */
export const listEmulatorAuthAccounts = async (options: AuthSourceOptions): Promise<AuthAccount[]> => {
  const fetchImpl = options.fetch ?? (globalThis.fetch as unknown as FetchLike);
  const base = `${options.emulatorHost.replace(/\/$/, '')}/identitytoolkit.googleapis.com/v1/projects/${options.projectId}/accounts:batchGet`;
  const out: AuthAccount[] = [];
  let pageToken: string | undefined;
  do {
    const params = new URLSearchParams({ maxResults: '500' });
    if (pageToken) params.set('nextPageToken', pageToken);
    const res = await fetchImpl(`${base}?${params}`, { headers: { authorization: 'Bearer owner' } });
    if (!res.ok) throw new Error(`Auth accounts:batchGet: HTTP ${res.status}`);
    const page = JSON.parse(await res.text()) as { users?: (AuthAccount & Record<string, unknown>)[]; nextPageToken?: string };
    out.push(...(page.users ?? []).map(trimAccount));
    pageToken = page.users && page.users.length > 0 ? page.nextPageToken || undefined : undefined;
  } while (pageToken);
  return out;
};

/** `firebase auth:export users.json --format=json` -> accounts (password hashes are dropped on read). */
export const readAuthExport = (json: string): AuthAccount[] =>
  ((JSON.parse(json) as { users?: (AuthAccount & Record<string, unknown>)[] }).users ?? []).map(trimAccount);

/** The role a custom-claims JSON (`customAttributes`) grants: its `role` string, or admin for `admin: true`. */
export const claimRoleOf = (customAttributes: unknown): string | undefined => {
  if (typeof customAttributes !== 'string' || customAttributes.trim() === '') return undefined;
  try {
    const claims = JSON.parse(customAttributes) as Record<string, unknown>;
    if (typeof claims.role === 'string' && claims.role.trim() !== '') return claims.role;
    return claims.admin === true ? 'admin' : undefined;
  } catch {
    return undefined;
  }
};

/** A non-empty `passwordHash` (auth:export and batchGet both name it so): the account signs in with a password. */
const hasPasswordHash = (account: Record<string, unknown>): boolean => typeof account.passwordHash === 'string' && account.passwordHash !== '';

/**
 * Keeps the fields the Cognito export needs. Password hashes and salts are never kept (no passwords leave Firebase);
 * only the fact that a hash exists survives, as `hasPassword`, because some password accounts have no providerUserInfo.
 */
export const trimAccount = (account: AuthAccount & Record<string, unknown>): AuthAccount => ({
  localId: account.localId,
  ...(account.email ? { email: account.email } : {}),
  ...(account.emailVerified !== undefined ? { emailVerified: account.emailVerified } : {}),
  ...(account.displayName ? { displayName: account.displayName } : {}),
  ...(account.phoneNumber ? { phoneNumber: account.phoneNumber } : {}),
  ...(account.disabled ? { disabled: true } : {}),
  ...(account.createdAt ? { createdAt: String(account.createdAt) } : {}),
  ...(account.lastLoginAt ? { lastLoginAt: String(account.lastLoginAt) } : {}),
  ...(claimRoleOf(account.customAttributes) ? { claimRole: claimRoleOf(account.customAttributes) } : {}),
  ...(hasPasswordHash(account) || account.hasPassword === true ? { hasPassword: true } : {}),
  providerUserInfo: (account.providerUserInfo ?? []).map((p) => ({ providerId: p.providerId, ...(p.email ? { email: p.email } : {}) })),
});

/** Objects of a bucket through the GCS JSON API (the Storage emulator serves it too). */
export const listStorageObjects = async (options: { host: string; bucket: string; token: () => Promise<string>; fetch?: FetchLike }): Promise<StorageObject[]> => {
  const fetchImpl = options.fetch ?? (globalThis.fetch as unknown as FetchLike);
  const out: StorageObject[] = [];
  let pageToken: string | undefined;
  do {
    const params = new URLSearchParams({ maxResults: '1000' });
    if (pageToken) params.set('pageToken', pageToken);
    const res = await fetchImpl(`${options.host.replace(/\/$/, '')}/storage/v1/b/${encodeURIComponent(options.bucket)}/o?${params}`, {
      headers: { authorization: `Bearer ${await options.token()}` },
    });
    if (res.status === 404) return out;
    if (!res.ok) throw new Error(`Storage list ${options.bucket}: HTTP ${res.status}`);
    const page = JSON.parse(await res.text()) as { items?: { name: string; size?: string; contentType?: string; md5Hash?: string }[]; nextPageToken?: string };
    for (const item of page.items ?? []) {
      out.push({ bucket: options.bucket, name: item.name, size: Number(item.size ?? 0), ...(item.contentType ? { contentType: item.contentType } : {}), ...(item.md5Hash ? { md5Hash: item.md5Hash } : {}) });
    }
    pageToken = page.nextPageToken || undefined;
  } while (pageToken);
  return out;
};

export interface ExtractInput {
  readonly client: FirestoreRest;
  readonly outDir: string;
  readonly auth?: readonly AuthAccount[];
  readonly storage?: readonly StorageObject[];
  readonly source: string;
  readonly now: string;
}

/** Writes firestore.jsonl, auth.jsonl, storage.jsonl and a manifest with counts per collection pattern. */
export const extractSnapshot = async (input: ExtractInput): Promise<ExtractStats> => {
  const collections: Record<string, number> = {};
  let documents = 0;
  let missingParents = 0;
  const counting = async function* (): AsyncGenerator<SourceDoc> {
    for await (const doc of walkFirestore(input.client)) {
      documents += 1;
      if (doc.data === null) missingParents += 1;
      const pattern = collectionPattern(doc.path);
      collections[pattern] = (collections[pattern] ?? 0) + 1;
      yield doc;
    }
  };
  await writeJsonl(path.join(input.outDir, SNAPSHOT_FILES.docs), counting());
  await writeJsonl(path.join(input.outDir, SNAPSHOT_FILES.auth), input.auth ?? []);
  await writeJsonl(path.join(input.outDir, SNAPSHOT_FILES.storage), input.storage ?? []);
  const stats: ExtractStats = { documents, missingParents, collections: Object.fromEntries(Object.entries(collections).sort()) };
  await writeFile(
    path.join(input.outDir, SNAPSHOT_FILES.manifest),
    `${JSON.stringify({ source: input.source, extractedAt: input.now, authAccounts: input.auth?.length ?? 0, storageObjects: input.storage?.length ?? 0, ...stats }, null, 2)}\n`,
  );
  return stats;
};
