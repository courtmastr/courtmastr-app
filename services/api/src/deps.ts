// Dependency wiring shared by the Lambda entry point, the local runner and the tests.
import type { AccessTokenVerifier, VolunteerTokenVerifier } from './auth/verifiers';
import type { AppDeps } from './context';
import { createRepositories } from './data/repositories';
import { Table, type DocumentSender } from './data/table';
import { unavailableIdentityDirectory, type IdentityDirectory } from './identity/directory';
import { systemClock, ulidSource, type Clock, type IdSource } from './ids';
import { IntegrationUnavailable, LOCAL_WORKSPACE_CONFIG, type BugReportForwarder, type ObjectStore, type SnapshotPublisher, type WorkspaceConfig } from './integrations';
import { createLogger, type AppLogger } from './logging';
import { metricsFromEnv, type MetricsSink } from './metrics';
import { MembershipCache } from './middleware/membership-cache';
import { PartnerCredentials, partnerKeyModeFor, type PartnerKeyMode, type PartnerKeyVerifier } from './partner/credentials';
import type { SecretProvider } from './secrets';
import { DEFAULT_SCRYPT_COST, createPinHasher, type ScryptCost } from './volunteer/pin';
import { VolunteerSessions } from './volunteer/sessions';

export interface DepsOptions {
  readonly client: DocumentSender;
  readonly tableName: string;
  readonly accessTokens: AccessTokenVerifier;
  /** Overrides the real volunteer session verifier (unit tests only). */
  readonly volunteerTokens?: VolunteerTokenVerifier;
  /** Overrides the table-backed partner key verifier (unit tests only). */
  readonly partnerKeys?: PartnerKeyVerifier;
  readonly partnerRateLimit?: AppDeps['partnerRateLimit'];
  /** live or test partner keys. Unset: from COURTMASTR_ENV (prod is live, everything else test). */
  readonly partnerKeyMode?: PartnerKeyMode;
  readonly clock?: Clock;
  readonly ids?: IdSource;
  readonly logger?: AppLogger;
  /** EMF custom metrics. Default: EMF when COURTMASTR_ENV is set (a deployed function), otherwise none. */
  readonly metrics?: MetricsSink;
  readonly membershipCacheTtlMs?: number;
  readonly rateLimitOverrides?: AppDeps['rateLimitOverrides'];
  readonly ipHashSalt?: string;
  readonly identity?: IdentityDirectory;
  /** PIN pepper and session signing key. Without it every PIN and volunteer token operation fails closed. */
  readonly secrets?: SecretProvider;
  readonly scryptCost?: ScryptCost;
  /** The uploads bucket. Without it every upload operation answers 503 UPLOADS_UNAVAILABLE. */
  readonly objects?: ObjectStore;
  readonly bugReportForwarder?: BugReportForwarder | null;
  /** The projector trigger. Without it publishPublicSnapshot answers 503 PUBLISHING_UNAVAILABLE. */
  readonly snapshots?: SnapshotPublisher;
  readonly config?: WorkspaceConfig;
}

const unavailable = (code: IntegrationUnavailable['code']) => (): Promise<never> => Promise.reject(new IntegrationUnavailable(code));

const unconfiguredObjects: ObjectStore = {
  presignPut: unavailable('UPLOADS_UNAVAILABLE'),
  head: unavailable('UPLOADS_UNAVAILABLE'),
  read: unavailable('UPLOADS_UNAVAILABLE'),
  delete: unavailable('UPLOADS_UNAVAILABLE'),
  presignGet: unavailable('UPLOADS_UNAVAILABLE'),
};

const unconfiguredSnapshots: SnapshotPublisher = { requestPublish: unavailable('PUBLISHING_UNAVAILABLE') };

const unconfiguredSecrets: SecretProvider = {
  get: (name) => Promise.reject(new Error(`Secret ${name} is not configured`)),
};

export const createDeps = (options: DepsOptions): AppDeps => {
  const clock = options.clock ?? systemClock;
  const table = new Table(options.client, options.tableName);
  const repos = createRepositories(table);
  const ids = options.ids ?? ulidSource(clock);
  const logger = options.logger ?? createLogger();
  const membershipCache = new MembershipCache(clock, options.membershipCacheTtlMs ?? 30_000);
  const secrets = options.secrets ?? unconfiguredSecrets;
  const pins = createPinHasher(() => secrets.get('volunteerPinPepper'), options.scryptCost ?? DEFAULT_SCRYPT_COST);
  const volunteerSessions = new VolunteerSessions({ table, repos, clock, ids, secrets, pins, cache: membershipCache, logger });
  const partnerCredentials = new PartnerCredentials({ table, clock, ids, mode: options.partnerKeyMode ?? partnerKeyModeFor(process.env.COURTMASTR_ENV) });
  return {
    table,
    repos,
    clock,
    ids,
    logger,
    metrics: options.metrics ?? metricsFromEnv(process.env),
    accessTokens: options.accessTokens,
    volunteerTokens: options.volunteerTokens ?? volunteerSessions,
    partnerKeys: options.partnerKeys ?? partnerCredentials,
    partnerCredentials,
    membershipCache,
    rateLimitOverrides: options.rateLimitOverrides,
    ...(options.partnerRateLimit !== undefined ? { partnerRateLimit: options.partnerRateLimit } : {}),
    ipHashSalt: options.ipHashSalt ?? 'courtmastr-local',
    identity: options.identity ?? unavailableIdentityDirectory,
    secrets,
    pins,
    volunteerSessions,
    objects: options.objects ?? unconfiguredObjects,
    bugReportForwarder: options.bugReportForwarder ?? null,
    snapshots: options.snapshots ?? unconfiguredSnapshots,
    config: options.config ?? LOCAL_WORKSPACE_CONFIG,
  };
};
