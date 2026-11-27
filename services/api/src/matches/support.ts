// Shared pieces of the bracket and match commands: who the actor is, audit and activity items written inside the
// command transaction (COR-08), match id resolution through MatchRef (AP28), and the scoring config of a match.
import { resolveMatchScoringConfig, type CategoryScoringSource, type ScoringConfig } from '@courtmastr/domain';
import { partnerActorId } from '../auth/principal';
import type { RequestContext } from '../context';
import { gsiKeys, keys } from '../data/keys';
import { auditItem } from '../data/repositories/tournaments';
import type { CategoryRecord, TournamentRecord } from '../data/repositories';
import type { Item, Table } from '../data/table';
import { errors } from '../http/problem';
import { bracketKeys } from '../data/bracket/scope';
import { activeBulkLease, bracketBusy, fromMatchStateItem, type MatchStateRecord } from './match-state';

export interface Actor {
  /**
   * User id, `vol:<sessionId>` for a volunteer scorekeeper (the same command path, ARCH-03), or
   * `partner-<credentialId>` for a partner API key (INT-02; `actorRole` is then the partner term that granted the call).
   */
  readonly actorId: string;
  readonly actorRole: string;
}

export const actorOf = (ctx: RequestContext): Actor => {
  const principal = ctx.principal;
  const role = ctx.authz.grantedBy ?? 'unknown';
  if (principal.kind === 'user') return { actorId: principal.userId ?? `sub:${principal.sub}`, actorRole: role };
  if (principal.kind === 'volunteer') return { actorId: `vol:${principal.sessionId}`, actorRole: role };
  if (principal.kind === 'partner') return { actorId: partnerActorId(principal.credentialId), actorRole: role };
  return { actorId: 'anonymous', actorRole: role };
};

/**
 * Organizer-level grants (force overrides, corrections). Scorekeepers and volunteers are not; a partner key with
 * scope `manage` is organizer-equivalent inside its org (INT-02, ARCH-02).
 */
export const isOrganizerLevel = (ctx: RequestContext): boolean =>
  ctx.authz.grantedBy === 'platform:admin' ||
  ctx.authz.grantedBy === 'org:admin' ||
  ctx.authz.grantedBy === 'tournament:organizer' ||
  // A manage key is organizer-level on every route it reaches, including the ones a sync term grants.
  (ctx.principal.kind === 'partner' && ctx.principal.scope === 'manage');

export interface AuditDetails {
  readonly action: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly description: string;
  readonly metadata?: Record<string, unknown>;
}

export const commandAudit = (ctx: RequestContext, tournamentId: string, details: AuditDetails): Item => {
  const actor = actorOf(ctx);
  return auditItem({ id: ctx.deps.ids.next(), tournamentId, ...actor, ...details, now: ctx.now.toISOString() });
};

/** Activity feed entry (server-written only, SEC-12), with the AP14 day index. */
export const activityItem = (ctx: RequestContext, tournamentId: string, kind: string, message: string, entityId: string): Item => {
  const now = ctx.now.toISOString();
  const activityId = ctx.deps.ids.next();
  return {
    ...keys.activity(tournamentId, now, activityId),
    ...gsiKeys.activityDay(now, tournamentId, activityId),
    type: 'Activity',
    id: activityId,
    tournamentId,
    kind,
    message,
    entityId,
    createdAt: now,
  };
};

export interface MatchRef {
  readonly scope: string;
  readonly bracketMatchId: string;
}

/** MatchRef never changes, so the mapping is cached without expiry (DDB 1, AP28). Bounded to stay small. */
const refCache = new Map<string, MatchRef>();
const REF_CACHE_LIMIT = 20_000;

export const resolveMatchRef = async (table: Table, tournamentId: string, matchId: string): Promise<MatchRef> => {
  const cacheKey = `${tournamentId}|${matchId}`;
  const cached = refCache.get(cacheKey);
  if (cached) return cached;
  const item = await table.get(keys.matchRef(tournamentId, matchId), { consistent: true });
  if (!item) throw errors.notFound('MATCH_NOT_FOUND', 'Match not found.');
  const ref = { scope: item.scope as string, bracketMatchId: item.bracketMatchId as string };
  if (refCache.size >= REF_CACHE_LIMIT) refCache.clear();
  refCache.set(cacheKey, ref);
  return ref;
};

export const forgetMatchRef = (tournamentId: string, matchId: string): void => {
  refCache.delete(`${tournamentId}|${matchId}`);
};

/**
 * The MatchState behind an API match id (strong read). A deleted match is a 404 even if the ref is cached. Commands
 * pass `now`: a match fenced by a live bulk bracket lease is then refused with 409 BRACKET_BUSY (DDB 4.2).
 */
export const loadMatchState = async (table: Table, tournamentId: string, matchId: string, now?: string): Promise<MatchStateRecord> => {
  const ref = await resolveMatchRef(table, tournamentId, matchId);
  const item = await table.get(bracketKeys.matchState(tournamentId, ref.scope, ref.bracketMatchId), { consistent: true });
  if (!item || item.apiMatchId !== matchId) {
    forgetMatchRef(tournamentId, matchId);
    throw errors.notFound('MATCH_NOT_FOUND', 'Match not found.');
  }
  if (now !== undefined && activeBulkLease(item, now)) throw bracketBusy();
  return fromMatchStateItem(item);
};

const asNumber = (value: unknown): number | null => (value === null || value === undefined || value === '' ? null : Number(value));

/** The scoring config of a match: tournament settings, category override, elimination-stage override (packages/domain). */
export const scoringConfigFor = (tournament: TournamentRecord, category: CategoryRecord | null, stageId: string | null): ScoringConfig => {
  const source: CategoryScoringSource | null = category
    ? {
        scoringOverrideEnabled: category.scoringOverrideEnabled,
        scoringConfig: (category.scoringConfig ?? null) as CategoryScoringSource['scoringConfig'],
        eliminationScoringEnabled: category.eliminationScoringEnabled,
        eliminationScoringConfig: (category.eliminationScoringConfig ?? null) as CategoryScoringSource['eliminationScoringConfig'],
        eliminationStageId: asNumber(category.eliminationStageId),
      }
    : null;
  return resolveMatchScoringConfig(tournament.settings as Partial<ScoringConfig>, source, stageId);
};

export const loadTournament = async (ctx: RequestContext, tournamentId: string): Promise<TournamentRecord> => {
  const tournament = await ctx.deps.repos.tournaments.get(tournamentId, { consistent: true });
  if (!tournament) throw errors.notFound('TOURNAMENT_NOT_FOUND', 'Tournament not found.');
  return tournament;
};

export const loadCategory = async (ctx: RequestContext, tournamentId: string, categoryId: string): Promise<CategoryRecord> => {
  const category = await ctx.deps.repos.categories.get(tournamentId, categoryId);
  if (!category) throw errors.notFound('CATEGORY_NOT_FOUND', 'Category not found.');
  return category;
};
