// Copy executor IO for storage.ts copyObjects: a GCS reader over the JSON API (`?alt=media`, also served by the
// Storage emulator), an S3 writer (HeadObject size check, PutObject) and a local-directory writer for rehearsals.
import { mkdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { HeadObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import type { FetchLike } from './firestore/rest';
import type { ManifestEntry, ObjectSink, ObjectSource, Visibility } from './storage';

export type BinaryFetch = (url: string, init: { headers: Record<string, string> }) => Promise<{ ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer> }>;

export const gcsSource = (options: { host: string; token: () => Promise<string>; fetch?: BinaryFetch }): ObjectSource => ({
  async read(entry: ManifestEntry): Promise<Uint8Array> {
    const fetchImpl = options.fetch ?? (globalThis.fetch as unknown as BinaryFetch);
    const url = `${options.host.replace(/\/$/, '')}/storage/v1/b/${encodeURIComponent(entry.bucket)}/o/${encodeURIComponent(entry.name)}?alt=media`;
    const res = await fetchImpl(url, { headers: { authorization: `Bearer ${await options.token()}` } });
    if (!res.ok) throw new Error(`GCS read ${entry.source}: HTTP ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  },
});

/** Public objects carry no ACL: the bucket policy serves `branding/*` through CloudFront OAC; the rest stays private. */
export const s3Sink = (client: Pick<S3Client, 'send'>, bucket: string): ObjectSink => ({
  async exists(key: string, bytes: number): Promise<boolean> {
    try {
      const head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
      return head.ContentLength === bytes;
    } catch (err) {
      const name = (err as { name?: string }).name;
      if (name === 'NotFound' || name === 'NoSuchKey') return false;
      throw err;
    }
  },
  async write(key: string, body: Uint8Array, contentType: string | undefined, visibility: Visibility): Promise<void> {
    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        ServerSideEncryption: 'AES256',
        CacheControl: visibility === 'public' ? 'public, max-age=31536000, immutable' : 'private, no-store',
      }),
    );
  },
});

export const directorySink = (root: string): ObjectSink => ({
  async exists(key: string, bytes: number): Promise<boolean> {
    try {
      return (await stat(path.join(root, key))).size === bytes;
    } catch {
      return false;
    }
  },
  async write(key: string, body: Uint8Array): Promise<void> {
    const file = path.join(root, key);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, body);
  },
});

export type { FetchLike };
