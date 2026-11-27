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
}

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

  private async request<T>(method: string, url: string, body?: unknown): Promise<T> {
    const res = await this.fetchImpl(url, {
      method,
      headers: { authorization: `Bearer ${await this.options.token()}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) throw new FirestoreRestError(res.status, `Firestore ${method} ${url.replace(this.root, '')}: HTTP ${res.status} ${text.slice(0, 300)}`);
    return (text ? JSON.parse(text) : {}) as T;
  }

  /** Collection ids directly under the database root (no path) or under a document. */
  async listCollectionIds(docPath?: string): Promise<string[]> {
    const ids: string[] = [];
    let pageToken: string | undefined;
    do {
      const url = `${this.root}${docPath ? `/${docPath}` : ''}:listCollectionIds`;
      const page = await this.request<{ collectionIds?: string[]; nextPageToken?: string }>('POST', url, { pageSize: this.options.pageSize ?? 300, pageToken });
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
      const page = await this.request<{ documents?: RestDocument[]; nextPageToken?: string }>('GET', `${this.root}/${collectionPath}?${params}`);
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
      const doc = await this.request<RestDocument>('GET', `${this.root}/${docPath}`);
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
