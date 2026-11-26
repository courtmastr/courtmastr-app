// Minimal API Gateway HTTP API (payload format 2.0) shapes. Declared here instead of depending on @types/aws-lambda;
// field names match the AWS payload exactly so the Lambda entry point accepts the real event.

export interface ApiGatewayProxyEventV2 {
  readonly version: '2.0';
  /** "METHOD /path/{param}" as declared in the API, or "$default". */
  readonly routeKey: string;
  readonly rawPath: string;
  readonly rawQueryString: string;
  readonly cookies?: readonly string[];
  /** Header names are lower-case; repeated headers are joined with commas. */
  readonly headers: Readonly<Record<string, string | undefined>>;
  /** Repeated query parameters are joined with commas. */
  readonly queryStringParameters?: Readonly<Record<string, string | undefined>>;
  readonly pathParameters?: Readonly<Record<string, string | undefined>>;
  readonly body?: string;
  readonly isBase64Encoded: boolean;
  readonly requestContext: {
    readonly accountId?: string;
    readonly apiId?: string;
    readonly domainName?: string;
    readonly requestId: string;
    readonly routeKey: string;
    readonly stage: string;
    readonly time?: string;
    readonly timeEpoch: number;
    readonly http: {
      readonly method: string;
      readonly path: string;
      readonly protocol?: string;
      readonly sourceIp: string;
      readonly userAgent?: string;
    };
  };
}

export interface ApiGatewayProxyResultV2 {
  statusCode: number;
  headers?: Record<string, string>;
  body?: string;
  isBase64Encoded?: boolean;
}

/** The request as the middleware chain sees it: parsed, with lower-case header names. */
export interface ApiRequest {
  readonly requestId: string;
  readonly method: string;
  readonly path: string;
  readonly routeKey: string;
  readonly sourceIp: string;
  readonly headers: Readonly<Record<string, string>>;
  pathParams: Record<string, string>;
  query: Record<string, unknown>;
  /** Raw body text (before JSON parsing), used for idempotency hashing. */
  readonly rawBody: string | undefined;
  body: unknown;
}

export interface ApiResponse {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
  /** Defaults to application/json when a body is present. */
  contentType?: string;
}
