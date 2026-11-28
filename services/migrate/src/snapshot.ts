// The extract snapshot (DDB 10.2 step 3): one JSON object per Firestore document, NDJSON. Paths are slash-separated
// Firestore paths relative to the database root (`tournaments/T/categories/C/match/0`). `data` is null for a "missing"
// parent: a path that only exists because it has subcollections (common for legacy bracket roots).
import { once } from 'node:events';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';

export type SourceValue = string | number | boolean | null | SourceValue[] | { [key: string]: SourceValue };
export type SourceData = Record<string, SourceValue>;

export interface SourceDoc {
  readonly path: string;
  readonly data: SourceData | null;
  readonly createTime?: string;
  readonly updateTime?: string;
}

/** A Firebase Auth account as `firebase auth:export --format=json` writes it (and the emulator's batchGet returns). */
export interface AuthAccount {
  readonly localId: string;
  readonly email?: string;
  readonly emailVerified?: boolean;
  readonly displayName?: string;
  readonly phoneNumber?: string;
  readonly disabled?: boolean;
  readonly createdAt?: string;
  readonly lastLoginAt?: string;
  /** The role in the Firebase custom claims (`role`, or `admin: true`), for the O6 role report; other claims are dropped. */
  readonly claimRole?: string;
  /** True when the account has a password hash; the hash and salt themselves are dropped on read (extract trimAccount). */
  readonly hasPassword?: boolean;
  readonly providerUserInfo?: readonly { readonly providerId: string; readonly email?: string; readonly rawId?: string }[];
}

/** A Cloud Storage object (GCS JSON API `objects.list` item, trimmed). */
export interface StorageObject {
  readonly bucket: string;
  readonly name: string;
  readonly size: number;
  readonly contentType?: string;
  readonly md5Hash?: string;
}

export interface Snapshot {
  readonly docs: readonly SourceDoc[];
  readonly auth: readonly AuthAccount[];
  readonly storage: readonly StorageObject[];
}

export const segments = (docPath: string): string[] => docPath.split('/');
export const docId = (docPath: string): string => docPath.slice(docPath.lastIndexOf('/') + 1);
export const parentDocPath = (docPath: string): string | null => {
  const parts = segments(docPath);
  return parts.length > 2 ? parts.slice(0, -2).join('/') : null;
};

export const writeJsonl = async (file: string, rows: Iterable<unknown> | AsyncIterable<unknown>): Promise<number> => {
  await mkdir(path.dirname(file), { recursive: true });
  const out = createWriteStream(file, { encoding: 'utf8' });
  let count = 0;
  for await (const row of rows as AsyncIterable<unknown>) {
    // events.once rejects on 'error' and removes both listeners afterwards (no listener build-up on backpressure).
    if (!out.write(`${JSON.stringify(row)}\n`)) await once(out, 'drain');
    count += 1;
  }
  await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
  return count;
};

export async function* readJsonl<T>(file: string): AsyncGenerator<T> {
  const lines = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of lines) {
    const trimmed = line.trim();
    if (trimmed) yield JSON.parse(trimmed) as T;
  }
}

export const readAll = async <T>(file: string): Promise<T[]> => {
  const out: T[] = [];
  for await (const row of readJsonl<T>(file)) out.push(row);
  return out;
};

export const SNAPSHOT_FILES = { docs: 'firestore.jsonl', auth: 'auth.jsonl', storage: 'storage.jsonl', manifest: 'manifest.json' } as const;

/** Reads a snapshot directory written by `extract`; missing auth or storage files read as empty. */
export const readSnapshot = async (dir: string): Promise<Snapshot> => {
  const optional = async <T>(file: string): Promise<T[]> => {
    try {
      return await readAll<T>(path.join(dir, file));
    } catch (err) {
      if ((err as { code?: string }).code === 'ENOENT') return [];
      throw err;
    }
  };
  return {
    docs: await readAll<SourceDoc>(path.join(dir, SNAPSHOT_FILES.docs)),
    auth: await optional<AuthAccount>(SNAPSHOT_FILES.auth),
    storage: await optional<StorageObject>(SNAPSHOT_FILES.storage),
  };
};
