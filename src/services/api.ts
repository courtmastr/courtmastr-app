// CourtMastr API access for the SPA (ADR-001 4.2 rule 7, E8).
// Stores call the generated client through this module; they never build URLs or talk to a backend SDK.
// Every non-2xx answer is an RFC 9457 problem document, turned here into a typed ApiError that is surfaced
// through the toast queue (CP-005) unless the caller asks for silence.
import { createApiClient, type ApiClient, type TokenProvider } from '@courtmastr/api-client';
import type { Schema } from '@courtmastr/api-types';
import { logger } from '@/utils/logger';

export type { ApiClient } from '@courtmastr/api-client';
export type { Schema } from '@courtmastr/api-types';

export type Problem = Schema<'Problem'>;

/** The base URL of the versioned API. Relative in local dev, where Vite proxies `/v1` to `npm run api:dev`. */
export const API_BASE_URL: string = (import.meta.env.VITE_API_BASE_URL as string | undefined)?.replace(/\/$/, '') || '/v1';

/** Sent as `X-CourtMastr-Client` so the API can answer 426 to outdated long-lived PWAs. */
export const CLIENT_VERSION: string = (import.meta.env.VITE_APP_VERSION as string | undefined) || '0.0.0-dev';

export type ApiErrorKind =
  | 'bad_request'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'precondition_failed'
  | 'precondition_required'
  | 'unprocessable'
  | 'rate_limited'
  | 'upgrade_required'
  | 'server'
  | 'network';

export interface ApiFieldError {
  readonly pointer?: string;
  readonly code?: string;
  readonly detail?: string;
}

const kindForStatus = (status: number): ApiErrorKind => {
  switch (status) {
    case 400: return 'bad_request';
    case 401: return 'unauthorized';
    case 403: return 'forbidden';
    case 404: return 'not_found';
    case 409: return 'conflict';
    case 412: return 'precondition_failed';
    case 422: return 'unprocessable';
    case 426: return 'upgrade_required';
    case 428: return 'precondition_required';
    case 429: return 'rate_limited';
    default: return status >= 500 ? 'server' : 'bad_request';
  }
};

const DEFAULT_MESSAGES: Record<ApiErrorKind, string> = {
  bad_request: 'The request was not valid.',
  unauthorized: 'Your session has ended. Please sign in again.',
  forbidden: 'You do not have permission to do that.',
  not_found: 'That item could not be found.',
  conflict: 'That change conflicts with the current data. Refresh and try again.',
  precondition_failed: 'Someone else changed this item. Refresh and try again.',
  precondition_required: 'This change needs the latest version. Refresh and try again.',
  unprocessable: 'That change is not allowed right now.',
  rate_limited: 'Too many attempts. Please wait a moment and try again.',
  upgrade_required: 'A new version of CourtMastr is available. Reload the page to continue.',
  server: 'The server had a problem. Please try again.',
  network: 'Network error. Check your connection and try again.',
};

/** A failed API call: the HTTP status, the problem `code` and the server's detail, typed for callers to branch on. */
export class ApiError extends Error {
  readonly kind: ApiErrorKind;
  readonly status: number;
  readonly code?: string;
  readonly detail?: string;
  readonly correlationId?: string;
  readonly fieldErrors: readonly ApiFieldError[];
  readonly problem?: Problem;

  constructor(status: number, problem?: Partial<Problem> | null, cause?: unknown) {
    const kind: ApiErrorKind = status === 0 ? 'network' : kindForStatus(status);
    super(problem?.detail || problem?.title || DEFAULT_MESSAGES[kind]);
    if (cause !== undefined) Object.defineProperty(this, 'cause', { value: cause, enumerable: false });
    this.name = 'ApiError';
    this.kind = kind;
    this.status = status;
    this.code = problem?.code;
    this.detail = problem?.detail;
    this.correlationId = problem?.correlationId;
    this.fieldErrors = problem?.errors ?? [];
    this.problem = problem && typeof problem.status === 'number' ? (problem as Problem) : undefined;
  }

  /** A message fit for a toast: the server's detail when it gave one, otherwise a plain explanation of the status. */
  get userMessage(): string {
    if (this.kind === 'upgrade_required' || this.kind === 'network' || this.kind === 'server') return DEFAULT_MESSAGES[this.kind];
    const fieldDetail = this.fieldErrors.find((e) => e.detail)?.detail;
    return this.detail || fieldDetail || DEFAULT_MESSAGES[this.kind];
  }
}

export const isApiError = (value: unknown): value is ApiError => value instanceof ApiError;

/** True when the error is an ApiError with one of the given problem codes or statuses. */
export const isApiErrorWith = (value: unknown, match: { status?: number; code?: string }): value is ApiError =>
  isApiError(value) && (match.status === undefined || value.status === match.status) && (match.code === undefined || value.code === match.code);

let tokenProvider: TokenProvider = () => null;
const unauthorizedListeners = new Set<(error: ApiError) => void>();

/** Installed by the auth store: returns the signed-in user's access token (refreshed when needed). */
export const setAccessTokenProvider = (provider: TokenProvider): void => {
  tokenProvider = provider;
};

/** The signed-in user's access token, for transports outside the HTTP client (the realtime socket). */
export const getAccessToken = async (): Promise<string | null> => (await tokenProvider()) ?? null;

/** Called when an authenticated call gets 401, so the auth store can end the session. Returns an unsubscribe. */
export const onUnauthorized = (listener: (error: ApiError) => void): (() => void) => {
  unauthorizedListeners.add(listener);
  return () => unauthorizedListeners.delete(listener);
};

/** The typed client. Paths, params and bodies are checked against api/openapi.yaml at compile time. */
export const api: ApiClient = createApiClient(resolveBaseUrl(API_BASE_URL), () => tokenProvider(), { clientVersion: CLIENT_VERSION });

function resolveBaseUrl(base: string): string {
  // openapi-fetch builds absolute Request URLs; a relative base needs the page origin.
  if (/^https?:\/\//i.test(base)) return base;
  const origin = typeof window !== 'undefined' && window.location?.origin ? window.location.origin : 'http://localhost';
  return `${origin}${base.startsWith('/') ? '' : '/'}${base}`;
}

/** Per-request headers that authenticate with a volunteer (PIN) session token instead of the staff JWT. */
export const volunteerAuth = (sessionToken: string): { Authorization: string } => ({ Authorization: `Bearer ${sessionToken}` });

/** A fresh Idempotency-Key for one logical command (retries of that command reuse it). */
export const newIdempotencyKey = (): string => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const hex = Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

export interface CallOptions {
  /**
   * Toast on failure (CP-005). `true` (default) toasts the error's own message; a string is used as the prefix
   * ("Failed to save court: <reason>"); `false` leaves feedback to the caller.
   */
  readonly toast?: boolean | string;
  /** Statuses that are an expected outcome for this call: no toast and no error log (the error is still thrown). */
  readonly quietStatuses?: readonly number[];
  /** Called with the HTTP response of a successful answer (e.g. to read a header the data does not carry). */
  readonly onResponse?: (response: Response) => void;
}

/**
 * C-10: the header the service worker's `scorer-match` rule (vite.config.ts) adds to an answer it served from its
 * cache instead of the network. Such a copy may be stale; the scoring store re-reads it with `cache: 'no-store'`.
 */
export const SW_CACHE_HEADER = 'x-cm-from-cache';

/** True when the service worker answered from its cache (see SW_CACHE_HEADER). */
export const servedFromSwCache = (response: Pick<Response, 'headers'> | undefined): boolean =>
  response?.headers?.get(SW_CACHE_HEADER) === '1';

interface FetchResult<T> {
  data?: T;
  error?: unknown;
  response: Response;
}

type Toaster = (type: 'success' | 'error' | 'warning' | 'info', message: string) => void;
let toaster: Toaster | null = null;

/** Installed at app start (the notification store); tests can leave it unset. */
export const setApiToaster = (next: Toaster | null): void => {
  toaster = next;
};

const report = (error: ApiError, options: CallOptions): void => {
  if (options.quietStatuses?.includes(error.status)) return;
  // status, code and correlationId are what a client error report carries to join the server log (src/services/clientErrors.ts).
  logger.error(`API call failed (${error.status} ${error.code ?? error.kind})`, {
    status: error.status,
    code: error.code ?? null,
    correlationId: error.correlationId ?? null,
    ...(error.correlationId ? {} : { error }),
  });
  if (error.status === 401) unauthorizedListeners.forEach((listener) => listener(error));
  const toast = options.toast ?? true;
  if (!toast || !toaster) return;
  toaster('error', typeof toast === 'string' ? `${toast}: ${error.userMessage}` : error.userMessage);
};

/** Turns anything a call threw or answered with into an ApiError. */
export const toApiError = (status: number, body: unknown, cause?: unknown): ApiError => {
  const problem = body && typeof body === 'object' ? (body as Partial<Problem>) : null;
  return new ApiError(status, problem, cause);
};

/**
 * Awaits a client call and returns its data, or throws a typed ApiError (after surfacing it, see CallOptions).
 * 204 answers resolve to `undefined`.
 */
export const call = async <T>(request: Promise<FetchResult<T>>, options: CallOptions = {}): Promise<T> => {
  let result: FetchResult<T>;
  try {
    result = await request;
  } catch (cause) {
    const error = new ApiError(0, null, cause);
    report(error, options);
    throw error;
  }
  if (result.error !== undefined || !result.response.ok) {
    const error = toApiError(result.response.status, result.error);
    report(error, options);
    throw error;
  }
  options.onResponse?.(result.response);
  return result.data as T;
};

/** Collects every page of a cursor-paginated list operation. */
export const collectPages = async <Item>(
  fetchPage: (cursor: string | undefined) => Promise<{ items: Item[]; nextCursor?: string | null }>,
  maxPages = 50,
): Promise<Item[]> => {
  const items: Item[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page += 1) {
    const result = await fetchPage(cursor);
    items.push(...result.items);
    if (!result.nextCursor) break;
    cursor = result.nextCursor;
  }
  return items;
};

/** ISO date-time strings from the API become Dates; absent or invalid values stay undefined. */
export const toDate = (value: string | null | undefined): Date | undefined => {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
};

/** A Date (or date-like) value for a request body. */
export const toIso = (value: Date | string | number | null | undefined): string | undefined => {
  if (value === null || value === undefined || value === '') return undefined;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
};
