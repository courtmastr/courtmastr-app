// Dependency wiring shared by the Lambda entry point, the local runner and the tests.
import type { AccessTokenVerifier, VolunteerTokenVerifier } from './auth/verifiers';
import type { AppDeps } from './context';
import { createRepositories } from './data/repositories';
import { Table, type DocumentSender } from './data/table';
import { unavailableIdentityDirectory, type IdentityDirectory } from './identity/directory';
import { systemClock, ulidSource, type Clock, type IdSource } from './ids';
import { createLogger, type AppLogger } from './logging';
import { MembershipCache } from './middleware/membership-cache';
import type { SecretProvider } from './secrets';
import { DEFAULT_SCRYPT_COST, createPinHasher, type ScryptCost } from './volunteer/pin';
import { VolunteerSessions } from './volunteer/sessions';

export interface DepsOptions {
  readonly client: DocumentSender;
  readonly tableName: string;
  readonly accessTokens: AccessTokenVerifier;
  /** Overrides the real volunteer session verifier (unit tests only). */
  readonly volunteerTokens?: VolunteerTokenVerifier;
  readonly clock?: Clock;
  readonly ids?: IdSource;
  readonly logger?: AppLogger;
  readonly membershipCacheTtlMs?: number;
  readonly rateLimitOverrides?: AppDeps['rateLimitOverrides'];
  readonly ipHashSalt?: string;
  readonly identity?: IdentityDirectory;
  /** PIN pepper and session signing key. Without it every PIN and volunteer token operation fails closed. */
  readonly secrets?: SecretProvider;
  readonly scryptCost?: ScryptCost;
}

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
  return {
    table,
    repos,
    clock,
    ids,
    logger,
    accessTokens: options.accessTokens,
    volunteerTokens: options.volunteerTokens ?? volunteerSessions,
    membershipCache,
    rateLimitOverrides: options.rateLimitOverrides,
    ipHashSalt: options.ipHashSalt ?? 'courtmastr-local',
    identity: options.identity ?? unavailableIdentityDirectory,
    secrets,
    pins,
    volunteerSessions,
  };
};
