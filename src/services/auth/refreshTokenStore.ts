// Where the Cognito refresh token lives between reloads (ADR-001 4.4): IndexedDB, never localStorage.
// Access and ID tokens stay in memory only.

export interface StoredRefreshToken {
  readonly username: string;
  readonly refreshToken: string;
}

export interface RefreshTokenStore {
  load(): Promise<StoredRefreshToken | null>;
  save(value: StoredRefreshToken): Promise<void>;
  clear(): Promise<void>;
}

const DB_NAME = 'courtmastr-auth';
const STORE = 'tokens';
const KEY = 'cognito-refresh';

const openDb = (): Promise<IDBDatabase> =>
  new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed'));
  });

const run = async <T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const request = action(db.transaction(STORE, mode).objectStore(STORE));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
    });
  } finally {
    db.close();
  }
};

const isStored = (value: unknown): value is StoredRefreshToken =>
  !!value &&
  typeof value === 'object' &&
  typeof (value as StoredRefreshToken).username === 'string' &&
  typeof (value as StoredRefreshToken).refreshToken === 'string';

/** IndexedDB-backed store; falls back to memory where IndexedDB is unavailable (private windows, tests). */
export const createRefreshTokenStore = (): RefreshTokenStore => {
  let memory: StoredRefreshToken | null = null;
  const available = typeof indexedDB !== 'undefined';
  return {
    async load() {
      if (!available) return memory;
      try {
        const value = await run('readonly', (store) => store.get(KEY));
        return isStored(value) ? value : null;
      } catch {
        return memory;
      }
    },
    async save(value) {
      memory = value;
      if (!available) return;
      try {
        await run('readwrite', (store) => store.put(value, KEY));
      } catch {
        // Kept in memory: the session lasts until reload.
      }
    },
    async clear() {
      memory = null;
      if (!available) return;
      try {
        await run('readwrite', (store) => store.delete(KEY));
      } catch {
        // Nothing persisted to clear.
      }
    },
  };
};

/** In-memory store (tests and SSR). */
export const createMemoryRefreshTokenStore = (): RefreshTokenStore => {
  let memory: StoredRefreshToken | null = null;
  return {
    async load() {
      return memory;
    },
    async save(value) {
      memory = value;
    },
    async clear() {
      memory = null;
    },
  };
};
