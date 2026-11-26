// RFC 9457 problem details (`application/problem+json`), the error format of every non-2xx response.
import type { ApiResponse } from './types';

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';
const PROBLEM_BASE = 'https://api.courtmastr.app/problems/';

export interface ProblemFieldError {
  readonly pointer: string;
  readonly code: string;
  readonly detail?: string;
}

export interface ProblemDocument {
  type: string;
  title: string;
  status: number;
  detail?: string;
  instance?: string;
  code?: string;
  correlationId?: string;
  errors?: ProblemFieldError[];
  [extension: string]: unknown;
}

const TITLES: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  409: 'Conflict',
  412: 'Precondition Failed',
  415: 'Unsupported Media Type',
  422: 'Unprocessable Content',
  428: 'Precondition Required',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  501: 'Not Implemented',
  503: 'Service Unavailable',
};

export interface ApiErrorOptions {
  readonly detail?: string;
  readonly errors?: ProblemFieldError[];
  readonly headers?: Record<string, string>;
  /** Extra problem members (RFC 9457 extensions), e.g. `current` on 412. */
  readonly extensions?: Record<string, unknown>;
}

/** A failure that maps to a client-visible problem response. Anything else becomes a 500 with only a correlationId. */
export class ApiError extends Error {
  readonly detail?: string;
  readonly errors?: ProblemFieldError[];
  readonly headers?: Record<string, string>;
  readonly extensions?: Record<string, unknown>;

  constructor(
    readonly status: number,
    readonly code: string,
    options: ApiErrorOptions = {},
  ) {
    super(options.detail ?? code);
    this.name = 'ApiError';
    this.detail = options.detail;
    this.errors = options.errors;
    this.headers = options.headers;
    this.extensions = options.extensions;
  }
}

export const isApiError = (err: unknown): err is ApiError => err instanceof ApiError;

const typeFor = (code: string): string => `${PROBLEM_BASE}${code.toLowerCase().replace(/_/g, '-')}`;

export const problemResponse = (err: ApiError, correlationId: string): ApiResponse => {
  const body: ProblemDocument = {
    ...(err.extensions ?? {}),
    type: typeFor(err.code),
    title: TITLES[err.status] ?? 'Error',
    status: err.status,
    code: err.code,
    correlationId,
  };
  if (err.detail) body.detail = err.detail;
  if (err.errors && err.errors.length > 0) body.errors = err.errors;
  return { status: err.status, headers: { ...(err.headers ?? {}) }, body, contentType: PROBLEM_CONTENT_TYPE };
};

/** The response for unexpected failures: no message, stack or internal path leaves the service (API-006). */
export const internalErrorResponse = (correlationId: string): ApiResponse =>
  problemResponse(new ApiError(500, 'INTERNAL_ERROR', { detail: 'Unexpected error. Quote the correlationId to support.' }), correlationId);

// Common errors, so handlers and middleware use the same codes.
export const errors = {
  unauthorized: (detail = 'A valid bearer token is required.'): ApiError =>
    new ApiError(401, 'UNAUTHORIZED', { detail, headers: { 'www-authenticate': 'Bearer' } }),
  forbidden: (code = 'FORBIDDEN', detail = 'The caller is not allowed to perform this operation.'): ApiError => new ApiError(403, code, { detail }),
  notFound: (code = 'NOT_FOUND', detail = 'Resource not found.'): ApiError => new ApiError(404, code, { detail }),
  conflict: (code: string, detail: string): ApiError => new ApiError(409, code, { detail }),
  unprocessable: (code: string, detail: string): ApiError => new ApiError(422, code, { detail }),
  preconditionFailed: (detail = 'If-Match does not match the current version.', extensions?: Record<string, unknown>): ApiError =>
    new ApiError(412, 'VERSION_CONFLICT', { detail, extensions }),
  preconditionRequired: (): ApiError => new ApiError(428, 'PRECONDITION_REQUIRED', { detail: 'This operation requires an If-Match header.' }),
  badRequest: (code: string, detail: string, fieldErrors?: ProblemFieldError[]): ApiError => new ApiError(400, code, { detail, errors: fieldErrors }),
  notImplemented: (operationId: string): ApiError => new ApiError(501, 'NOT_IMPLEMENTED', { detail: `${operationId} has no handler yet.` }),
};
