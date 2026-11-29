// Cross-origin reads of public data (issue #231): a partner site (a facility's own page) may fetch the public GET
// operations from the browser. Only GET operations under /public/* with no security get these headers, so no
// authenticated route and no public write ever answers a cross-origin caller. No credentials: the origin is `*`.
// The read models under /v1/public/* never reach the Lambda; CloudFront adds the same headers there (cdn module), and
// it also answers the read (GET, HEAD) preflight of /v1/public/* paths, since API Gateway has no OPTIONS routes.
import type { OperationAuthz } from '@courtmastr/api-schema';
import type { ApiResponse } from './types';

export const PUBLIC_READ_CORS_HEADERS: Readonly<Record<string, string>> = {
  'access-control-allow-origin': '*',
  'access-control-expose-headers': 'ETag, Retry-After',
};

/** A GET under /public/* that needs no credential. */
export const isPublicRead = (operation: Pick<OperationAuthz, 'method' | 'path' | 'security'>): boolean =>
  operation.method === 'GET' && operation.path.startsWith('/public/') && operation.security.length === 0;

/** The response with the public-read CORS headers when the operation is a public read; otherwise unchanged. */
export const withPublicReadCors = (
  operation: Pick<OperationAuthz, 'method' | 'path' | 'security'> | undefined,
  response: ApiResponse,
): ApiResponse =>
  operation && isPublicRead(operation) ? { ...response, headers: { ...(response.headers ?? {}), ...PUBLIC_READ_CORS_HEADERS } } : response;
