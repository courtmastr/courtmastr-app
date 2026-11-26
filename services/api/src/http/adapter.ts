// API Gateway HTTP API v2 adapter: APIGatewayProxyEventV2 -> ApiRequest, ApiResponse -> structured result.
import type { ApiGatewayProxyEventV2, ApiGatewayProxyResultV2, ApiRequest, ApiResponse } from './types';

export const toApiRequest = (event: ApiGatewayProxyEventV2, requestId: string): ApiRequest => {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(event.headers ?? {})) if (value !== undefined) headers[name.toLowerCase()] = value;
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
    sourceIp: event.requestContext.http.sourceIp,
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
