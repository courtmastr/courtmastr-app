// CourtMastr API access for the mobile app. Same contract as the web app (packages/api-client over the generated
// types); every non-2xx answer is an RFC 9457 problem document, turned into a typed ApiError here.
import { createApiClient, type ApiClient, type TokenProvider } from '@courtmastr/api-client';
import type { Schema } from '@courtmastr/api-types';
import { apiBaseUrl, CLIENT_VERSION } from './config';

export type { Schema } from '@courtmastr/api-types';
export type Problem = Schema<'Problem'>;

const FRIENDLY: Record<number, string> = {
  0: 'No connection. Check your signal and try again.',
  401: 'Your session has ended. Sign in or enter the PIN again.',
  403: 'You do not have access to that.',
  404: 'That item could not be found.',
  409: 'That changed on another device. Showing the latest.',
  412: 'That changed on another device. Showing the latest.',
  426: 'A new version of CourtMastr is available. Update the app to continue.',
  429: 'Too many attempts. Wait a moment and try again.',
};

/** A failed API call: HTTP status (0 for network), the problem `code` and the server's detail. */
export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly problem?: Partial<Problem> & Record<string, unknown>;

  constructor(status: number, problem?: (Partial<Problem> & Record<string, unknown>) | null, cause?: unknown) {
    super(problem?.detail || problem?.title || FRIENDLY[status] || (status >= 500 ? 'The server had a problem. Try again.' : 'The request was not accepted.'));
    if (cause !== undefined) Object.defineProperty(this, 'cause', { value: cause, enumerable: false });
    this.name = 'ApiError';
    this.status = status;
    this.code = problem?.code;
    this.problem = problem ?? undefined;
  }

  get isNetwork(): boolean {
    return this.status === 0;
  }

  /** Retryable later: network, throttling or a server fault. */
  get isTransient(): boolean {
    return this.status === 0 || this.status === 429 || this.status >= 500;
  }

  /** A message fit for a toast. */
  get userMessage(): string {
    if (this.status === 0 || this.status >= 500 || this.status === 426) return FRIENDLY[this.status] ?? this.message;
    return this.problem?.detail || FRIENDLY[this.status] || this.message;
  }
}

export const isApiError = (value: unknown): value is ApiError => value instanceof ApiError;

let tokenProvider: TokenProvider = () => null;

/** Installed by the session store: the signed-in user's access token (refreshed when needed), or none. */
export const setAccessTokenProvider = (provider: TokenProvider): void => {
  tokenProvider = provider;
};

export const getAccessToken = async (): Promise<string | null> => (await tokenProvider()) ?? null;

export const api: ApiClient = createApiClient(apiBaseUrl(), () => tokenProvider(), { clientVersion: CLIENT_VERSION });

/** Per-request headers that authenticate with a volunteer (PIN) session token instead of the user's JWT. */
export const bearer = (token: string): { Authorization: string } => ({ Authorization: `Bearer ${token}` });

interface FetchResult<T> {
  data?: T;
  error?: unknown;
  response: Response;
}

/** Awaits a client call and returns its data, or throws an ApiError. 204 answers resolve to `undefined`. */
export const call = async <T>(request: Promise<FetchResult<T>>): Promise<T> => {
  let result: FetchResult<T>;
  try {
    result = await request;
  } catch (cause) {
    throw new ApiError(0, null, cause);
  }
  if (result.error !== undefined || !result.response.ok) {
    const body = result.error && typeof result.error === 'object' ? (result.error as Partial<Problem> & Record<string, unknown>) : null;
    throw new ApiError(result.response.status, body);
  }
  return result.data as T;
};

/** A fresh Idempotency-Key for one logical command (retries of that command reuse it). */
export const newIdempotencyKey = (): string => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const hex = Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

/** The If-Match header value for a version. */
export const ifMatch = (version: number): string => `"${version}"`;
