// Storage copy plan (DDB 10.1 "Storage objects", 10.2 step 8): Firebase Storage paths -> S3 keys in the API's
// upload layout (workspace/uploads.ts), a manifest the copy executor (behind --execute) walks, and the URL rewrites the
// transform applies to tournament logos, sponsor logos and org logo/banner. public-snapshots/* is never copied: the
// projector regenerates every public file (SEC-11).
import type { StorageObject } from './snapshot';

export type Visibility = 'public' | 'private';

export interface StorageTarget {
  readonly key: string;
  readonly visibility: Visibility;
}

export type ManifestAction = 'copy' | 'skip_regenerated' | 'unmapped';

export interface ManifestEntry {
  readonly source: string;
  readonly bucket: string;
  readonly name: string;
  readonly action: ManifestAction;
  readonly key?: string;
  readonly visibility?: Visibility;
  readonly bytes: number;
  readonly contentType?: string;
  readonly md5Hash?: string;
}

const SAFE_SEGMENT = /^[A-Za-z0-9_.-]{1,200}$/;

/** Firebase Storage path -> S3 key; null for paths that are not copied (public snapshots) or not known. */
export const mapStoragePath = (name: string): StorageTarget | 'regenerated' | null => {
  const parts = name.split('/');
  if (parts.some((p) => !SAFE_SEGMENT.test(p) || p === '.' || p === '..')) return null;
  if (parts[0] === 'public-snapshots') return 'regenerated';
  if (parts[0] === 'tournaments' && parts.length >= 4 && parts[2] === 'branding') {
    return { key: ['branding', 'tournaments', parts[1], ...parts.slice(3)].join('/'), visibility: 'public' };
  }
  if (parts[0] === 'orgs' && parts.length >= 3) return { key: ['branding', 'orgs', parts[1], ...parts.slice(2)].join('/'), visibility: 'public' };
  if (parts[0] === 'bug-reports' && parts.length >= 3) return { key: ['bug-screenshots', parts[1], ...parts.slice(2)].join('/'), visibility: 'private' };
  return null;
};

/**
 * The storage object path inside a Firebase download URL (`https://firebasestorage.googleapis.com/v0/b/<bucket>/o/<path>`,
 * the emulator's `http://127.0.0.1:9199/v0/b/...`, `https://storage.googleapis.com/<bucket>/<path>`) or a `gs://` URL.
 */
export const storagePathOfUrl = (url: string): { bucket: string; name: string } | null => {
  const gs = /^gs:\/\/([^/]+)\/(.+)$/.exec(url);
  if (gs) return { bucket: gs[1], name: gs[2] };
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const v0 = /^\/v0\/b\/([^/]+)\/o\/([^/]+)$/.exec(parsed.pathname);
  if (v0) return { bucket: decodeURIComponent(v0[1]), name: decodeURIComponent(v0[2]) };
  if (parsed.hostname === 'storage.googleapis.com') {
    const [, bucket, ...rest] = parsed.pathname.split('/');
    if (bucket && rest.length > 0) return { bucket, name: rest.map(decodeURIComponent).join('/') };
  }
  return null;
};

export interface UrlRewrite {
  readonly from: string;
  readonly to: string;
  readonly key: string;
  readonly referencedBy: string;
}

/** Rewrites a Firebase Storage URL to its CloudFront URL; other URLs (external sites) are kept as they are. */
export const rewriteAssetUrl = (url: string, assetBaseUrl: string, referencedBy: string, rewrites: UrlRewrite[]): { url: string; key?: string } => {
  const located = storagePathOfUrl(url);
  if (!located) return { url };
  const target = mapStoragePath(located.name);
  if (!target || target === 'regenerated' || target.visibility !== 'public') return { url };
  const to = `${assetBaseUrl.replace(/\/$/, '')}/${target.key}`;
  rewrites.push({ from: url, to, key: target.key, referencedBy });
  return { url: to, key: target.key };
};

export const buildStorageManifest = (objects: readonly StorageObject[]): ManifestEntry[] =>
  objects.map((o) => {
    const target = mapStoragePath(o.name);
    const base = { source: `gs://${o.bucket}/${o.name}`, bucket: o.bucket, name: o.name, bytes: o.size, ...(o.contentType ? { contentType: o.contentType } : {}), ...(o.md5Hash ? { md5Hash: o.md5Hash } : {}) };
    if (target === 'regenerated') return { ...base, action: 'skip_regenerated' as const };
    if (!target) return { ...base, action: 'unmapped' as const };
    return { ...base, action: 'copy' as const, key: target.key, visibility: target.visibility };
  });

export interface ObjectSource {
  read(entry: ManifestEntry): Promise<Uint8Array>;
}

export interface ObjectSink {
  /** True when the key already holds an object of this size (a rerun skips it). */
  exists(key: string, bytes: number): Promise<boolean>;
  write(key: string, body: Uint8Array, contentType: string | undefined, visibility: Visibility): Promise<void>;
}

export interface CopySummary {
  readonly planned: number;
  readonly copied: number;
  readonly skippedExisting: number;
  readonly skippedNotCopied: number;
  readonly bytes: number;
  readonly failed: { readonly source: string; readonly error: string }[];
}

/** Copies every `copy` entry; without `execute` it only counts (dry run). Reruns skip keys that already exist. */
export const copyObjects = async (
  manifest: readonly ManifestEntry[],
  io: { source: ObjectSource; sink: ObjectSink },
  options: { execute: boolean },
): Promise<CopySummary> => {
  let copied = 0;
  let skippedExisting = 0;
  let bytes = 0;
  const failed: { source: string; error: string }[] = [];
  const copies = manifest.filter((e) => e.action === 'copy' && e.key);
  for (const entry of copies) {
    if (!options.execute) {
      bytes += entry.bytes;
      continue;
    }
    try {
      if (await io.sink.exists(entry.key as string, entry.bytes)) {
        skippedExisting += 1;
        continue;
      }
      const body = await io.source.read(entry);
      await io.sink.write(entry.key as string, body, entry.contentType, entry.visibility ?? 'private');
      copied += 1;
      bytes += body.byteLength;
    } catch (err) {
      failed.push({ source: entry.source, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { planned: copies.length, copied, skippedExisting, skippedNotCopied: manifest.length - copies.length, bytes, failed };
};
