// Shared types for the middleware chain and handlers.
import type { OperationAuthz, OperationId, RateLimit } from '@courtmastr/api-schema';
import type { AccessTokenVerifier, VolunteerTokenVerifier } from './auth/verifiers';
import type { Principal } from './auth/principal';
import type { Repositories } from './data/repositories';
import type { IdentityDirectory } from './identity/directory';
import type { BugReportForwarder, ObjectStore, SnapshotPublisher, WorkspaceConfig } from './integrations';
import type { Table } from './data/table';
import type { ApiRequest, ApiResponse } from './http/types';
import type { Clock, IdSource } from './ids';
import type { AppLogger } from './logging';
import type { MetricsSink } from './metrics';
import type { AuthzContext } from './middleware/authorize';
import type { IdempotencyHandle } from './middleware/idempotency';
import type { MembershipCache } from './middleware/membership-cache';
import type { PartnerCredentials, PartnerKeyVerifier } from './partner/credentials';
import type { SecretProvider } from './secrets';
import type { PinHasher } from './volunteer/pin';
import type { VolunteerSessions } from './volunteer/sessions';

export interface AppDeps {
  readonly table: Table;
  readonly repos: Repositories;
  readonly clock: Clock;
  readonly ids: IdSource;
  readonly logger: AppLogger;
  /** EMF custom metrics (ADR-001 4.9). */
  readonly metrics: MetricsSink;
  readonly accessTokens: AccessTokenVerifier;
  readonly volunteerTokens: VolunteerTokenVerifier;
  /** Verifies partner API keys (`cmk_...`, INT-01): one consistent read per request, never cached. */
  readonly partnerKeys: PartnerKeyVerifier;
  /** Partner credential management (create, list, rotate, revoke). */
  readonly partnerCredentials: PartnerCredentials;
  readonly membershipCache: MembershipCache;
  /** The user directory (Cognito in AWS; in-memory locally). */
  readonly identity: IdentityDirectory;
  readonly secrets: SecretProvider;
  readonly pins: PinHasher;
  /** PIN exchange, refresh, sign-out and the real volunteer token verifier. */
  readonly volunteerSessions: VolunteerSessions;
  /**
   * Per-operation rate-limit overrides (local runner and tests). `null` disables the spec limit.
   * Production uses exactly the spec's x-courtmastr-rate-limit values.
   */
  readonly rateLimitOverrides?: Partial<Record<OperationId, RateLimit | null>>;
  /**
   * The per-credential quota of partner keys (every partner request counts, whatever the operation). Unset: the
   * default PARTNER_RATE_LIMIT; `null` disables it (tests only).
   */
  readonly partnerRateLimit?: RateLimit | null;
  /** Salt for hashing source IPs in rate-limit subjects. */
  readonly ipHashSalt: string;
  /** The private uploads bucket (presigned PUT, validation on complete). */
  readonly objects: ObjectStore;
  /** GitHub forwarding of bug reports; null keeps reports `received` for a later forwarder (SEC-14). */
  readonly bugReportForwarder: BugReportForwarder | null;
  /** The projector trigger for public read models (E7). The API never writes public files (SEC-11). */
  readonly snapshots: SnapshotPublisher;
  readonly config: WorkspaceConfig;
}

export interface RequestContext {
  readonly operationId: OperationId;
  readonly operation: OperationAuthz;
  readonly request: ApiRequest;
  readonly logger: AppLogger;
  readonly deps: AppDeps;
  /** Request start time; use it for every timestamp written by this request. */
  readonly now: Date;
  principal: Principal;
  authz: AuthzContext;
  /** Parsed If-Match version, or null when the header is absent. */
  ifMatch: number | null;
  idempotency: IdempotencyHandle | null;
  /**
   * Set while submitScoreEvents applies one offline-outbox event through a match command: the command's MatchState
   * write consumes the event's per-match sequence number atomically (lastSeq, recentEvents; COR-02).
   */
  scoreEvent?: ScoreEventStamp | null;
}

export interface ScoreEventStamp {
  readonly eventId: string;
  readonly sequence: number;
}

export type Handler = (ctx: RequestContext) => Promise<ApiResponse>;

export interface HandlerOptions {
  /**
   * The handler deduplicates by Idempotency-Key itself (scorePoint: the key is the event id, checked against the
   * match's recent events inside the conditional write, DDB 5.3), so the middleware writes no idempotency record.
   */
  readonly selfIdempotent?: boolean;
}

export interface HandlerDefinition extends HandlerOptions {
  readonly operationId: OperationId;
  readonly handle: Handler;
}

/** Declares the handler of one operation. The module path must be src/handlers/<tag>/<operationId>.ts (checked by api:gen). */
export const defineHandler = (operationId: OperationId, handle: Handler, options: HandlerOptions = {}): HandlerDefinition => ({ operationId, handle, ...options });

export type RouteLoaders = Partial<Record<OperationId, () => Promise<HandlerDefinition>>>;
