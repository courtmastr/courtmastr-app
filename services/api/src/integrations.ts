// Injectable integrations of the workspace APIs (ADR-001 E5): the upload bucket (presigned S3 PUT), the bug report
// forwarder (GitHub, token from SSM) and the public snapshot trigger (the E7 projector). Handlers only see these
// interfaces; the Lambda wires the AWS implementations and the local runner and tests use in-memory ones.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { Clock } from './ids';
import type { SecretProvider } from './secrets';

/** Raised by unconfigured integrations; the error mapper answers 503 with the code. */
export class IntegrationUnavailable extends Error {
  constructor(readonly code: 'UPLOADS_UNAVAILABLE' | 'PUBLISHING_UNAVAILABLE') {
    super(code);
    this.name = 'IntegrationUnavailable';
  }
}

// ------------------------------------------------------------------ object store (uploads bucket)

export interface PresignedPut {
  readonly url: string;
  /** Headers the PUT must send exactly as given (they are part of the signature). */
  readonly headers: Record<string, string>;
}

export interface StoredObject {
  readonly contentLength: number;
  readonly contentType?: string;
}

export interface ObjectStore {
  presignPut(input: { key: string; contentType: string; contentLength: number; expiresInSeconds: number }): Promise<PresignedPut>;
  head(key: string): Promise<StoredObject | null>;
  /** The first `maxBytes` bytes of the object (magic-byte checks, CSV import). */
  read(key: string, maxBytes: number): Promise<Uint8Array | null>;
  delete(key: string): Promise<void>;
  /** A short-lived read URL (admin views of private objects such as bug screenshots). */
  presignGet(key: string, expiresInSeconds: number): Promise<string>;
}

const OBJECT_KEY = /^[A-Za-z0-9/_.-]{1,512}$/;
const assertKey = (key: string): string => {
  if (!OBJECT_KEY.test(key) || key.includes('..')) throw new Error(`Invalid object key ${JSON.stringify(key)}`);
  return key;
};

/** S3 with @aws-sdk/client-s3 + s3-request-presigner (ADR 4.2). Content-Type and Content-Length are signed. */
export const s3ObjectStore = (options: { bucket: string; region?: string; client?: S3Client }): ObjectStore => {
  const client = options.client ?? new S3Client({ region: options.region });
  const bucket = options.bucket;
  return {
    async presignPut({ key, contentType, contentLength, expiresInSeconds }) {
      const command = new PutObjectCommand({ Bucket: bucket, Key: assertKey(key), ContentType: contentType, ContentLength: contentLength });
      const url = await getSignedUrl(client, command, { expiresIn: expiresInSeconds, signableHeaders: new Set(['content-type', 'content-length']) });
      return { url, headers: { 'content-type': contentType, 'content-length': String(contentLength) } };
    },
    async head(key) {
      try {
        const out = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: assertKey(key) }));
        return { contentLength: Number(out.ContentLength ?? 0), contentType: out.ContentType };
      } catch (err) {
        const name = (err as { name?: string }).name;
        if (name === 'NotFound' || name === 'NoSuchKey') return null;
        throw err;
      }
    },
    async read(key, maxBytes) {
      try {
        const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: assertKey(key), Range: `bytes=0-${Math.max(0, maxBytes - 1)}` }));
        return out.Body ? await out.Body.transformToByteArray() : new Uint8Array();
      } catch (err) {
        if ((err as { name?: string }).name === 'NoSuchKey') return null;
        throw err;
      }
    },
    async delete(key) {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: assertKey(key) }));
    },
    async presignGet(key, expiresInSeconds) {
      return getSignedUrl(client, new GetObjectCommand({ Bucket: bucket, Key: assertKey(key) }), { expiresIn: expiresInSeconds });
    },
  };
};

/**
 * In-memory bucket for the local runner and the tests. presignPut returns a URL on the dev server
 * (`<baseUrl>/__dev/objects/<key>?exp=..&sig=..`) whose PUT handler checks the signature, expiry and the signed
 * headers like S3 would, so the client side of the upload flow is exercised for real.
 */
export class MemoryObjectStore implements ObjectStore {
  private readonly objects = new Map<string, { bytes: Uint8Array; contentType?: string }>();

  constructor(
    private readonly baseUrl: () => string,
    private readonly clock: Clock,
    private readonly signingKey = 'local-object-store-signing-key',
  ) {}

  private sign(key: string, exp: number, contentType: string, contentLength: number): string {
    return createHmac('sha256', this.signingKey).update(`${key}|${exp}|${contentType}|${contentLength}`).digest('base64url');
  }

  async presignPut({
    key,
    contentType,
    contentLength,
    expiresInSeconds,
  }: {
    key: string;
    contentType: string;
    contentLength: number;
    expiresInSeconds: number;
  }): Promise<PresignedPut> {
    const exp = Math.floor(this.clock.now().getTime() / 1000) + expiresInSeconds;
    const sig = this.sign(assertKey(key), exp, contentType, contentLength);
    const url = `${this.baseUrl()}/__dev/objects/${key.split('/').map(encodeURIComponent).join('/')}?exp=${exp}&sig=${sig}`;
    return { url, headers: { 'content-type': contentType, 'content-length': String(contentLength) } };
  }

  /** The dev server's PUT handler: 'ok' or why S3 would refuse the request. */
  acceptPut(input: { key: string; exp: number; sig: string; contentType: string; contentLength: number; bytes: Uint8Array }): 'ok' | 'expired' | 'signature' {
    if (!OBJECT_KEY.test(input.key)) return 'signature';
    if (input.exp < Math.floor(this.clock.now().getTime() / 1000)) return 'expired';
    const expected = Buffer.from(this.sign(input.key, input.exp, input.contentType, input.contentLength));
    const given = Buffer.from(input.sig);
    if (expected.length !== given.length || !timingSafeEqual(expected, given) || input.bytes.length !== input.contentLength) return 'signature';
    this.objects.set(input.key, { bytes: input.bytes, contentType: input.contentType });
    return 'ok';
  }

  /** Writes an object directly (tests: simulate a client that bypassed the signed headers). */
  putDirect(key: string, bytes: Uint8Array, contentType?: string): void {
    this.objects.set(assertKey(key), { bytes, contentType });
  }

  has(key: string): boolean {
    return this.objects.has(key);
  }

  async head(key: string): Promise<StoredObject | null> {
    const object = this.objects.get(key);
    return object ? { contentLength: object.bytes.length, contentType: object.contentType } : null;
  }

  async read(key: string, maxBytes: number): Promise<Uint8Array | null> {
    const object = this.objects.get(key);
    return object ? object.bytes.slice(0, maxBytes) : null;
  }

  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }

  async presignGet(key: string, expiresInSeconds: number): Promise<string> {
    const exp = Math.floor(this.clock.now().getTime() / 1000) + expiresInSeconds;
    return `${this.baseUrl()}/__dev/objects/${key.split('/').map(encodeURIComponent).join('/')}?exp=${exp}&read=1`;
  }
}

// ------------------------------------------------------------------ bug report forwarding (SEC-14)

export interface SanitizedBugReport {
  readonly id: string;
  readonly title: string;
  /** Markdown body built from escaped, allow-listed fields only. */
  readonly body: string;
}

export interface ForwardedIssue {
  readonly issueNumber: number;
  readonly issueUrl: string;
}

export interface BugReportForwarder {
  forward(report: SanitizedBugReport): Promise<ForwardedIssue>;
}

/**
 * GitHub issues API through global fetch (no extra dependency). The token comes from the SecretProvider
 * (`githubBugReportToken`: SSM SecureString in AWS), never from a plain environment variable (SEC-14).
 */
export const githubBugReportForwarder = (options: {
  repository: string;
  secrets: SecretProvider;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): BugReportForwarder => {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(options.repository)) throw new Error('GitHub repository must be owner/name');
  const doFetch = options.fetchImpl ?? fetch;
  return {
    async forward(report) {
      const token = await options.secrets.get('githubBugReportToken');
      const res = await doFetch(`https://api.github.com/repos/${options.repository}/issues`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/vnd.github+json',
          'content-type': 'application/json',
          'user-agent': 'courtmastr-api',
        },
        body: JSON.stringify({ title: report.title, body: report.body, labels: ['bug-report'] }),
        signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
      });
      if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
      const issue = (await res.json()) as { number?: unknown; html_url?: unknown };
      if (typeof issue.number !== 'number' || typeof issue.html_url !== 'string') throw new Error('Unexpected GitHub response');
      return { issueNumber: issue.number, issueUrl: issue.html_url };
    },
  };
};

/** Records what would have been forwarded (local runner, tests). */
export class RecordingBugReportForwarder implements BugReportForwarder {
  readonly forwarded: SanitizedBugReport[] = [];
  failNext = false;

  async forward(report: SanitizedBugReport): Promise<ForwardedIssue> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error('forwarding failed');
    }
    this.forwarded.push(report);
    return { issueNumber: this.forwarded.length, issueUrl: `https://github.com/example/courtmastr/issues/${this.forwarded.length}` };
  }
}

// ------------------------------------------------------------------ public snapshot trigger (SEC-11)

export interface SnapshotPublishRequest {
  readonly tournamentId: string;
  readonly slug: string;
  readonly requestedBy: string;
  readonly requestedAt: string;
  readonly version: number;
}

/**
 * Asks the projector (E7) to rebuild the tournament's public read models. Only the projector's IAM role writes
 * `public/*`; the API never writes public files and clients have no write path at all (SEC-11).
 */
export interface SnapshotPublisher {
  requestPublish(request: SnapshotPublishRequest): Promise<void>;
}

/**
 * The deployed trigger. publishPublicSnapshot bumps `publicSnapshot.version` on the Tournament META item; the
 * projector's DynamoDB Streams consumer sees the version go up and rebuilds snapshot.json. Nothing extra to send.
 */
export const streamSnapshotPublisher: SnapshotPublisher = {
  requestPublish: async (): Promise<void> => {},
};

export class RecordingSnapshotPublisher implements SnapshotPublisher {
  readonly requests: SnapshotPublishRequest[] = [];

  async requestPublish(request: SnapshotPublishRequest): Promise<void> {
    this.requests.push(request);
  }
}

// ------------------------------------------------------------------ configuration

export interface WorkspaceConfig {
  /** Origins of the SPA; bug report page URLs must be https URLs on one of them (SEC-14). */
  readonly appOrigins: readonly string[];
  /** CloudFront base URL of the public read models (`<base>/t/<slug>/snapshot.json`). */
  readonly publicBaseUrl: string;
  /** CloudFront base URL of public branding assets (`<base>/<objectKey>`). */
  readonly assetBaseUrl: string;
  /** Public WebSocket live tickets (ADR-001 O4): off by default; public viewers poll CloudFront read models. */
  readonly publicWsEnabled: boolean;
  /** The WebSocket API URL handed out with live tickets. */
  readonly wsUrl: string;
}

export const LOCAL_WORKSPACE_CONFIG: WorkspaceConfig = {
  appOrigins: ['https://localhost:3002', 'http://localhost:3002', 'https://courtmastr.app'],
  publicBaseUrl: 'http://localhost:3010/v1/public',
  assetBaseUrl: 'http://localhost:3010/__dev/assets',
  publicWsEnabled: false,
  wsUrl: 'ws://localhost:3010/ws',
};

/** PUBLIC_WS_ENABLED=1|true turns live tickets on; WS_URL names the WebSocket API (wss://ws.courtmastr.app/v1). */
export const liveTicketConfigFromEnv = (env: NodeJS.ProcessEnv): Pick<WorkspaceConfig, 'publicWsEnabled' | 'wsUrl'> => ({
  publicWsEnabled: env.PUBLIC_WS_ENABLED === '1' || env.PUBLIC_WS_ENABLED === 'true',
  wsUrl: env.WS_URL ?? LOCAL_WORKSPACE_CONFIG.wsUrl,
});

const csv = (value: string | undefined): string[] =>
  (value ?? '')
    .split(',')
    .map((v) => v.trim())
    .filter((v) => v.length > 0);

/**
 * Deployed configuration (Terraform sets these on every API function): APP_ORIGINS (comma-separated https origins),
 * PUBLIC_BASE_URL, ASSET_BASE_URL, WS_URL, PUBLIC_WS_ENABLED. Throws when one is missing, so a deployed function never
 * falls back to the localhost values of LOCAL_WORKSPACE_CONFIG.
 */
export const workspaceConfigFromEnv = (env: NodeJS.ProcessEnv): WorkspaceConfig => {
  const need = (name: string): string => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`Missing environment variable ${name}`);
    return value.replace(/\/$/, '');
  };
  const appOrigins = csv(env.APP_ORIGINS);
  if (appOrigins.length === 0) throw new Error('Missing environment variable APP_ORIGINS');
  return {
    appOrigins,
    publicBaseUrl: need('PUBLIC_BASE_URL'),
    assetBaseUrl: need('ASSET_BASE_URL'),
    publicWsEnabled: liveTicketConfigFromEnv(env).publicWsEnabled,
    wsUrl: need('WS_URL'),
  };
};
