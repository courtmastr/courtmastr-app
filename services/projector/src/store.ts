// Where public read models go. Only the projector holds a PublicObjectStore, and every implementation refuses keys
// outside `public/` (SEC-11; in AWS the projector role is also the only principal with s3:PutObject on public/*).
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

export interface PublicObject {
  readonly key: string;
  readonly body: string;
  readonly cacheControl: string;
  readonly contentType: string;
}

export interface PublicObjectStore {
  put(object: PublicObject): Promise<void>;
}

/** JSON read models, plus the schedule feeds (`.ics`, `.csv`, #230). */
const PUBLIC_KEY = /^public\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.(?:json|ics|csv)$/;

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

  async put(object: PublicObject): Promise<void> {
    assertPublicKey(object.key);
    this.objects.set(object.key, object);
    this.writes.push(object.key);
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

  async put(object: PublicObject): Promise<void> {
    const target = this.pathOf(object.key);
    await mkdir(path.dirname(target), { recursive: true });
    const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temp, object.body, 'utf8');
    await rename(temp, target);
    await writeFile(`${target}.meta.json`, JSON.stringify({ cacheControl: object.cacheControl, contentType: object.contentType }), 'utf8');
  }
}

/** The S3 PutObject surface the store needs (the real S3Client, or a stub). */
export interface S3Sender {
  send(command: PutObjectCommand): Promise<unknown>;
}

/** The private public-read-models bucket behind CloudFront (Origin Access Control). */
export class S3PublicStore implements PublicObjectStore {
  private readonly client: S3Sender;

  constructor(
    readonly bucket: string,
    client?: S3Sender,
  ) {
    this.client = client ?? (new S3Client({}) as unknown as S3Sender);
  }

  async put(object: PublicObject): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: assertPublicKey(object.key),
        Body: object.body,
        ContentType: object.contentType,
        CacheControl: object.cacheControl,
      }),
    );
  }
}
