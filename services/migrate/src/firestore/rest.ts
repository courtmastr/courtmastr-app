// A read-mostly Firestore client over the REST API (no firebase-admin, no new dependency). It talks to the emulator
// (`Authorization: Bearer owner` bypasses rules there) or to a real project with an OAuth access token of a read-only
// service account (`gcloud auth print-access-token --impersonate-service-account=...`). Only the reverse delta writes,
// and only through `commit` behind an explicit --execute.
import { decodeFields, type RestValue } from './values';
import type { SourceData } from '../snapshot';

export type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

export interface FirestoreRestOptions {
  /** `http://127.0.0.1:8080` for the emulator, `https://firestore.googleapis.com` for a project. */
  readonly host: string;
  readonly projectId: string;
  readonly databaseId?: string;
  /** Returns the bearer token: `owner` for the emulator, an OAuth access token otherwise. */
  readonly token: () => Promise<string>;
  readonly fetch?: FetchLike;
  readonly pageSize?: number;
  /** Retries of a read (GET, listCollectionIds) after a transient failure. Default 4; commits are never retried. */
  readonly maxRetries?: number;
  /** First retry delay in ms, doubled per attempt (with jitter, capped at 8 s). Default 500. */
  readonly retryBaseDelayMs?: number;
}

/** HTTP statuses worth another try for a read: throttling and the server-side transient errors. */
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
/** Network error codes (Node and undici) that mean the request did not get an answer, not that it was wrong. */
const RETRY_CODES = new Set([
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
]);

/** True when the error (or one of its causes, as undici wraps them in `fetch failed`) has a transient network code. */
export const isTransientNetworkError = (err: unknown): boolean => {
  let current: unknown = err;
  for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && RETRY_CODES.has(code)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface RestDocument {
  readonly name: string;
  readonly fields?: Record<string, RestValue>;
  readonly createTime?: string;
  readonly updateTime?: string;
}

export interface ListedDocument {
  readonly path: string;
  /** Null for a missing document (one that only has subcollections). */
  readonly data: SourceData | null;
  readonly createTime?: string;
  readonly updateTime?: string;
}

export interface RestWrite {
  readonly update?: { name: string; fields: Record<string, RestValue> };
  readonly updateMask?: { fieldPaths: string[] };
  readonly delete?: string;
  readonly currentDocument?: { exists?: boolean; updateTime?: string };
}

export class FirestoreRestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'FirestoreRestError';
  }
}

export class FirestoreRest {
  private readonly fetchImpl: FetchLike;
  readonly root: string;
  private readonly documentsPrefix: string;

  constructor(private readonly options: FirestoreRestOptions) {
    this.fetchImpl = options.fetch ?? (globalThis.fetch as unknown as FetchLike);
    const database = `projects/${options.projectId}/databases/${options.databaseId ?? '(default)'}`;
    this.documentsPrefix = `${database}/documents/`;
    this.root = `${options.host.replace(/\/$/, '')}/v1/${database}/documents`;
  }

  /** `projects/.../documents/a/b` -> `a/b`. */
  relativePath(name: string): string {
    const at = name.indexOf(this.documentsPrefix);
    return at === -1 ? name : name.slice(at + this.documentsPrefix.length);
  }

  fullName(docPath: string): string {
    return `${this.documentsPrefix}${docPath}`;
  }

  /** One REST call. A read (`retry`) is tried again with backoff on a transient network error or status. */
  private async request<T>(method: string, url: string, body?: unknown, retry = false): Promise<T> {
    const maxRetries = retry ? Math.max(0, this.options.maxRetries ?? 4) : 0;
    const baseDelay = this.options.retryBaseDelayMs ?? 500;
    for (let attempt = 0; ; attempt += 1) {
      let status: number;
      let text: string;
      try {
        const res = await this.fetchImpl(url, {
          method,
          headers: { authorization: `Bearer ${await this.options.token()}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        status = res.status;
        text = await res.text();
        if (res.ok) return (text ? JSON.parse(text) : {}) as T;
      } catch (err) {
        if (attempt >= maxRetries || !isTransientNetworkError(err)) throw err;
        await sleep(Math.min(8000, baseDelay * 2 ** attempt * (0.5 + Math.random() / 2)));
        continue;
      }
      if (attempt >= maxRetries || !RETRY_STATUSES.has(status)) {
        throw new FirestoreRestError(status, `Firestore ${method} ${url.replace(this.root, '')}: HTTP ${status} ${text.slice(0, 300)}`);
      }
      await sleep(Math.min(8000, baseDelay * 2 ** attempt * (0.5 + Math.random() / 2)));
    }
  }

  /** Collection ids directly under the database root (no path) or under a document. */
  async listCollectionIds(docPath?: string): Promise<string[]> {
    const ids: string[] = [];
    let pageToken: string | undefined;
    do {
      const url = `${this.root}${docPath ? `/${docPath}` : ''}:listCollectionIds`;
      const page = await this.request<{ collectionIds?: string[]; nextPageToken?: string }>('POST', url, { pageSize: this.options.pageSize ?? 300, pageToken }, true);
      ids.push(...(page.collectionIds ?? []));
      pageToken = page.nextPageToken || undefined;
    } while (pageToken);
    return ids.sort();
  }

  /** Every document of a collection, including missing parents (`showMissing`), page by page. */
  async *listDocuments(collectionPath: string): AsyncGenerator<ListedDocument> {
    let pageToken: string | undefined;
    do {
      const params = new URLSearchParams({ pageSize: String(this.options.pageSize ?? 300), showMissing: 'true' });
      if (pageToken) params.set('pageToken', pageToken);
      const page = await this.request<{ documents?: RestDocument[]; nextPageToken?: string }>('GET', `${this.root}/${collectionPath}?${params}`, undefined, true);
      for (const doc of page.documents ?? []) {
        const missing = !doc.createTime;
        yield {
          path: this.relativePath(doc.name),
          data: missing ? null : decodeFields(doc.fields ?? {}),
          ...(doc.createTime ? { createTime: doc.createTime } : {}),
          ...(doc.updateTime ? { updateTime: doc.updateTime } : {}),
        };
      }
      pageToken = page.nextPageToken || undefined;
    } while (pageToken);
  }

  async getDocument(docPath: string): Promise<ListedDocument | null> {
    try {
      const doc = await this.request<RestDocument>('GET', `${this.root}/${docPath}`, undefined, true);
      return { path: docPath, data: decodeFields(doc.fields ?? {}), createTime: doc.createTime, updateTime: doc.updateTime };
    } catch (err) {
      if (err instanceof FirestoreRestError && err.status === 404) return null;
      throw err;
    }
  }

  /** Atomic commit of at most 500 writes (the reverse delta only). */
  async commit(writes: readonly RestWrite[]): Promise<void> {
    if (writes.length > 500) throw new Error('A Firestore commit holds at most 500 writes');
    await this.request('POST', `${this.root}:commit`, { writes });
  }
}

/** Token provider for the emulator: `owner` is the emulator's rules-bypass credential. */
export const emulatorToken = async (): Promise<string> => 'owner';
