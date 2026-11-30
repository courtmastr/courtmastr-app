// Where public read models go. Only the projector holds a PublicObjectStore, and every implementation refuses keys
// outside `public/` (SEC-11; in AWS the projector role is also the only principal with s3:PutObject on public/*).
// Every object carries the generation of the rebuild that built it and a hash of its content; a store never replaces
// an object with one of an older generation (a slow rebuild that read older state cannot overwrite a newer one), and
// skips the write when the stored content hash already matches.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

export interface PublicObject {
  readonly key: string;
  readonly body: string;
  readonly cacheControl: string;
  readonly contentType: string;
  /** The rebuild's generation (the per-tournament counter, taken before reading): higher is newer. */
  readonly generation: number;
  /** Hash of body and Cache-Control: equal hashes mean the stored object needs no write. */
  readonly hash: string;
  /** Whose counter the generation comes from (`T#<tournamentId>` or `ORG#<orgId>`): generations order only within a scope. */
  readonly scope: string;
}

/** What put did: wrote it, left identical content alone, or left a newer generation alone. */
export type PutOutcome = 'written' | 'unchanged' | 'stale';

export interface PublicObjectStore {
  /** Writes the object unless the stored one has a newer generation or the same content hash. */
  put(object: PublicObject): Promise<PutOutcome>;
}

const isOlder = (generation: number, stored: number | undefined): boolean => stored !== undefined && Number.isFinite(stored) && generation < stored;

/**
 * Stale before unchanged: a newer generation of the same scope wins even when the content matches. Another scope (a
 * reused slug) or none (written before scopes) does not order against this one, so it is overwritten.
 */
const skipReason = (object: PublicObject, stored: { generation?: number; hash?: string; scope?: string } | undefined): PutOutcome | null => {
  if (!stored) return null;
  if (stored.scope === object.scope && isOlder(object.generation, stored.generation)) return 'stale';
  return stored.hash === object.hash ? 'unchanged' : null;
};

const PUBLIC_KEY = /^public\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.json$/;

export class PublicKeyError extends Error {
  constructor(key: string) {
    super(`Refusing to write outside public/: ${JSON.stringify(key)}`);
    this.name = 'PublicKeyError';
  }
}

export const assertPublicKey = (key: string): string => {
  if (!PUBLIC_KEY.test(key) || key.split('/').some((part) => part === '..' || part === '.')) throw new PublicKeyError(key);
  return key;
};

/** In-memory store (tests). */
export class MemoryPublicStore implements PublicObjectStore {
  readonly objects = new Map<string, PublicObject>();
  readonly writes: string[] = [];

  async put(object: PublicObject): Promise<PutOutcome> {
    assertPublicKey(object.key);
    const skip = skipReason(object, this.objects.get(object.key));
    if (skip) return skip;
    this.objects.set(object.key, object);
    this.writes.push(object.key);
    return 'written';
  }

  json<T = unknown>(key: string): T | undefined {
    const object = this.objects.get(key);
    return object ? (JSON.parse(object.body) as T) : undefined;
  }
}

/**
 * Local directory store: `<root>/public/...` plus a `<file>.meta.json` sidecar with the Cache-Control, which the dev
 * runner serves at the same paths CloudFront would. Writes go through a temp file and a rename, so a reader never
 * sees a half-written file.
 */
export class FileSystemPublicStore implements PublicObjectStore {
  constructor(readonly root: string) {}

  pathOf(key: string): string {
    return path.join(this.root, ...assertPublicKey(key).split('/'));
  }

  async put(object: PublicObject): Promise<PutOutcome> {
    const target = this.pathOf(object.key);
    // shortcut: read-then-write, not atomic across processes; fine for the single local dev projector.
    const stored = await readFile(`${target}.meta.json`, 'utf8').then((text) => JSON.parse(text) as { generation?: number; hash?: string; scope?: string }, () => undefined);
    const skip = skipReason(object, stored);
    if (skip) return skip;
    await mkdir(path.dirname(target), { recursive: true });
    const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temp, object.body, 'utf8');
    await rename(temp, target);
    await writeFile(`${target}.meta.json`, JSON.stringify({ cacheControl: object.cacheControl, contentType: object.contentType, generation: object.generation, hash: object.hash, scope: object.scope }), 'utf8');
    return 'written';
  }
}

/** The S3 HeadObject/PutObject surface the store needs (the real S3Client, or a stub). */
export interface S3Sender {
  send(command: PutObjectCommand | HeadObjectCommand): Promise<unknown>;
}

const statusOf = (err: unknown): number | undefined => (err as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata?.httpStatusCode;
/** Conditional-write attempts before giving up (another writer kept replacing the object in between). */
const PUT_ATTEMPTS = 5;

/** The private public-read-models bucket behind CloudFront (Origin Access Control). */
export class S3PublicStore implements PublicObjectStore {
  private readonly client: S3Sender;

  constructor(
    readonly bucket: string,
    client?: S3Sender,
  ) {
    this.client = client ?? (new S3Client({}) as unknown as S3Sender);
  }

  /**
   * Reads the stored generation and hash (one HeadObject; skips when newer or identical), then writes conditioned on the object not having changed since (If-Match
   * on its ETag, If-None-Match when absent). A concurrent writer in between (412, or 409 for a conditional race) means
   * read again.
   */
  async put(object: PublicObject): Promise<PutOutcome> {
    const key = assertPublicKey(object.key);
    for (let attempt = 1; ; attempt += 1) {
      const head = (await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key })).catch((err: unknown) => {
        // Only 404 is absent (the role has s3:ListBucket); a 403 is a permission error and must surface.
        if (statusOf(err) === 404) return null;
        throw err;
      })) as { ETag?: string; Metadata?: Record<string, string> } | null;
      const skip = head ? skipReason(object, { generation: Number(head.Metadata?.generation), hash: head.Metadata?.hash, scope: head.Metadata?.scope }) : null;
      if (skip) return skip;
      try {
        await this.client.send(
          new PutObjectCommand({
            Bucket: this.bucket,
            Key: key,
            Body: object.body,
            ContentType: object.contentType,
            CacheControl: object.cacheControl,
            Metadata: { generation: String(object.generation), hash: object.hash, scope: object.scope },
            ...(head?.ETag ? { IfMatch: head.ETag } : { IfNoneMatch: '*' }),
          }),
        );
        return 'written';
      } catch (err) {
        const status = statusOf(err);
        if ((status !== 412 && status !== 409) || attempt >= PUT_ATTEMPTS) throw err;
      }
    }
  }
}
