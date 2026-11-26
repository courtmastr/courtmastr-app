// Dependency wiring shared by the Lambda entry point, the local runner and the tests.
import type { AccessTokenVerifier, VolunteerTokenVerifier } from './auth/verifiers';
import { rejectingVolunteerVerifier } from './auth/verifiers';
import type { AppDeps } from './context';
import { createRepositories } from './data/repositories';
import { Table, type DocumentSender } from './data/table';
import { systemClock, ulidSource, type Clock, type IdSource } from './ids';
import { createLogger, type AppLogger } from './logging';
import { MembershipCache } from './middleware/membership-cache';

export interface DepsOptions {
  readonly client: DocumentSender;
  readonly tableName: string;
  readonly accessTokens: AccessTokenVerifier;
  readonly volunteerTokens?: VolunteerTokenVerifier;
  readonly clock?: Clock;
  readonly ids?: IdSource;
  readonly logger?: AppLogger;
  readonly membershipCacheTtlMs?: number;
  readonly rateLimitOverrides?: AppDeps['rateLimitOverrides'];
  readonly ipHashSalt?: string;
}

export const createDeps = (options: DepsOptions): AppDeps => {
  const clock = options.clock ?? systemClock;
  const table = new Table(options.client, options.tableName);
  return {
    table,
    repos: createRepositories(table),
    clock,
    ids: options.ids ?? ulidSource(clock),
    logger: options.logger ?? createLogger(),
    accessTokens: options.accessTokens,
    volunteerTokens: options.volunteerTokens ?? rejectingVolunteerVerifier,
    membershipCache: new MembershipCache(clock, options.membershipCacheTtlMs ?? 30_000),
    rateLimitOverrides: options.rateLimitOverrides,
    ipHashSalt: options.ipHashSalt ?? 'courtmastr-local',
  };
};
