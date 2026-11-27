// API Gateway HTTP API v2 adapter: APIGatewayProxyEventV2 -> ApiRequest, ApiResponse -> structured result.
import { createHash, timingSafeEqual } from 'node:crypto';
import type { ApiGatewayProxyEventV2, ApiGatewayProxyResultV2, ApiRequest, ApiResponse } from './types';

// Client IP behind CloudFront (issue #239). The SPA reaches the API through CloudFront, so API Gateway's `sourceIp`
// is a shared edge address. A CloudFront Function on the API behaviours (infra cdn module, viewer-ip.js) writes the
// visitor's address into `x-viewer-ip`, overwriting anything the visitor sent. A caller of the execute-api endpoint
// directly could set that header itself, so it is trusted only when the request also carries the origin secret:
// Terraform generates it, CloudFront adds it as the `x-origin-verify` origin header, and the functions get it as
// ORIGIN_VERIFY_SECRET. Without a configured secret (local runner, tests) or without a match, the address API
// Gateway saw is used. `cloudfront-viewer-address` ("<ip>:<port>") is accepted the same way if a later origin
// request policy forwards it. `X-Forwarded-For` is never read: the client controls it.
// The direct execute-api endpoint stays enabled; such callers are limited by their own address.
const ORIGIN_VERIFY_HEADER = 'x-origin-verify';
const VIEWER_IP_HEADER = 'x-viewer-ip';
const VIEWER_ADDRESS_HEADER = 'cloudfront-viewer-address';

const sameSecret = (given: string, expected: string): boolean =>
  timingSafeEqual(createHash('sha256').update(given).digest(), createHash('sha256').update(expected).digest());

/** "198.51.100.7:4711" -> "198.51.100.7"; IPv6 keeps its colons ("2001:db8::1:4711" -> "2001:db8::1"). */
const viewerIp = (address: string | undefined): string | undefined => {
  if (!address) return undefined;
  const cut = address.lastIndexOf(':');
  if (cut <= 0) return undefined;
  const ip = address.slice(0, cut).replace(/^\[|\]$/g, '');
  return ip.length > 0 ? ip : undefined;
};

export const toApiRequest = (event: ApiGatewayProxyEventV2, requestId: string, env: NodeJS.ProcessEnv = process.env): ApiRequest => {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(event.headers ?? {})) if (value !== undefined) headers[name.toLowerCase()] = value;
  const originSecret = env.ORIGIN_VERIFY_SECRET;
  const givenSecret = headers[ORIGIN_VERIFY_HEADER];
  const viaCloudFront = !!originSecret && givenSecret !== undefined && sameSecret(givenSecret, originSecret);
  // The secret is for this check only: keep it out of logs and handlers.
  delete headers[ORIGIN_VERIFY_HEADER];
  const query: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(event.queryStringParameters ?? {})) if (value !== undefined) query[name] = value;
  const pathParams: Record<string, string> = {};
  for (const [name, value] of Object.entries(event.pathParameters ?? {})) if (value !== undefined) pathParams[name] = value;
  const rawBody = event.body === undefined ? undefined : event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
  return {
    requestId,
    method: event.requestContext.http.method.toUpperCase(),
    path: event.rawPath,
    routeKey: event.routeKey,
    sourceIp: (viaCloudFront ? headers[VIEWER_IP_HEADER]?.trim() || viewerIp(headers[VIEWER_ADDRESS_HEADER]) : undefined) ?? event.requestContext.http.sourceIp,
    headers,
    pathParams,
    query,
    rawBody,
    body: undefined,
  };
};

export const toProxyResult = (response: ApiResponse, requestId: string): ApiGatewayProxyResultV2 => {
  const headers: Record<string, string> = { ...(response.headers ?? {}), 'x-request-id': requestId };
  if (response.body === undefined) return { statusCode: response.status, headers };
  headers['content-type'] = response.contentType ?? 'application/json';
  return { statusCode: response.status, headers, body: JSON.stringify(response.body), isBase64Encoded: false };
};
