// Bracket generation, regeneration and deletion, pool -> elimination and level brackets (ADR-001 E6, ARCH-02/04).
// brackets-manager runs only here, against the DynamoUnitOfWorkStorage of one scope; the client bracket path is
// retired (E8 deletes it from src/).
import { randomInt } from 'node:crypto';
import type { Schema } from '@courtmastr/api-types';
import {
  applyTieResolutions,
  buildPoolSummaries,
  crossPoolDraw,
  drawEntriesFor,
  findQualifierCutTies,
  tieResolutionProblem,
  buildResolvedPoolMatches,
  calculatePoolGroupCount,
  computeEliminationPreview,
  createSeedingArray,
  createSeedingArrayWithExistingOrder,
  createSequentialSeeding,
  nearestBracketSize,
  orderRegistrationsForPool,
  rankPools,
  rngSeedFromString,
  SeededRng,
  sortRegistrationsBySeed,
  type DrawEntry,
  type PoolLevelParticipant,
  type PoolStandingsMatch,
  type PoolStoredMatch,
  type PoolStoredScore,
  type PoolSummary,
  type QualifierTie,
  type TieResolution,
} from '@courtmastr/domain';
import type { RequestContext } from '../context';
import type { CategoryBracketFields, CategoryRecord, RegistrationRecord } from '../data/repositories';
import { levelsLeaseFree } from '../data/repositories/workspace';
import { keys } from '../data/keys';
import { TransactionConflictError, type Transaction } from '../data/transaction';
import { bracketKeys, bracketTournamentId, scopeOf } from '../data/bracket/scope';
import type { BracketId, BracketRecord } from '../data/bracket/uow-storage';
import { errors } from '../http/problem';
import { BracketSession, withScopeRetry } from './bracket-session';
import { holdsFloor, releaseHeld } from './floor';
import { syncMatchStates } from './bracket-sync';
import { isFinal, matchToApi, type MatchStateRecord } from './match-state';
import { elimDrawId, levelsDrawId, withDraw, withoutDraw } from './results';
import { actorOf, commandAudit } from './support';
import { matchParticipantNames } from '../workspace/stats';

type Bracket = Schema<'Bracket'>;
type GenerationRequest = Schema<'BracketGenerationRequest'>;
type QualifierCutMode = 'global_top_n' | 'pool_first_global' | 'top_n_per_pool';
type StageType = 'single_elimination' | 'double_elimination' | 'round_robin';
type SeedOrdering = 'inner_outer' | 'natural' | 'groups.effort_balanced';

/** O18: the synchronous (201) path covers up to 200 matches per category; larger events need the Operation path. */
export const MAX_MATCHES_PER_SCOPE = 200;
const ELIGIBLE: readonly RegistrationRecord['status'][] = ['approved', 'checked_in'];

const num = (value: unknown): number => (typeof value === 'number' ? value : Number(value ?? 0));

// ------------------------------------------------------------------ views

/** MatchStates with the versions they will have once the session commits (responses are built before the commit). */
export const projectedMatchStates = (session: BracketSession): MatchStateRecord[] =>
  session.matchStates().map((ms) => ({ ...ms, ver: session.projectedVersion(ms.bracketMatchId) }));

export const bracketToApi = (session: BracketSession, version: number, generated?: { at?: string; by?: string }, names?: ReadonlyMap<string, string>): Bracket => {
  const store = session.store;
  const stageView = (s: BracketRecord): Schema<'BracketStage'> => ({
    id: String(s.id),
    name: String(s.name ?? ''),
    type: s.type as StageType,
    number: num(s.number),
  });
  const groups = store.records('group').map((g) => ({ id: String(g.id), stageId: String(g.stage_id), number: num(g.number), label: `Pool ${num(g.number)}` }));
  const rounds = store.records('round').map((r) => ({ id: String(r.id), stageId: String(r.stage_id), groupId: String(r.group_id), number: num(r.number) }));
  const participants = store.records('participant').map((p) => ({
    id: String(p.id),
    registrationId: String(p.name),
    seed: typeof p.seed === 'number' ? p.seed : null,
  }));
  const matches = session
    .matchStates()
    .sort((a, b) => a.queueOrder - b.queueOrder)
    .map((ms) => matchToApi(ms, { names }));
  const view: Bracket = {
    tournamentId: session.tournamentId,
    categoryId: session.categoryId,
    levelId: session.levelId,
    stages: store.records('stage').map(stageView),
    groups,
    rounds,
    participants,
    matches,
    version,
  };
  if (generated?.at) view.generatedAt = generated.at;
  if (generated?.by) view.generatedBy = generated.by;
  return view;
};

/** Bracket view as it will be after the commit (projected versions). */
const projectedBracket = (session: BracketSession, ctx: RequestContext): Bracket => {
  const projected = projectedMatchStates(session);
  for (const ms of projected) session.setMatchState(ms);
  return bracketToApi(session, session.version + 1, { at: ctx.now.toISOString(), by: actorOf(ctx).actorId });
};

export const loadBracketView = async (ctx: RequestContext, tournamentId: string, scope: string): Promise<Bracket> => {
  const session = await BracketSession.load(ctx.deps.table, tournamentId, scope);
  if (!session.hasBracket) throw errors.notFound('BRACKET_NOT_FOUND', 'No bracket has been generated.');
  // The bracket page renders from this read alone, so its matches carry the participant display names.
  const names = await matchParticipantNames(ctx, tournamentId, session.matchStates());
  return bracketToApi(session, session.version, { at: session.meta?.generatedAt, by: session.meta?.generatedBy }, names);
};

// ------------------------------------------------------------------ participants and seeding

const rngFor = (rngSeed: string | undefined): SeededRng => new SeededRng(rngSeed ? rngSeedFromString(rngSeed) : randomInt(0, 2 ** 31));

const eligibleRegistrations = async (ctx: RequestContext, tournamentId: string, categoryId: string, requested?: readonly string[]): Promise<RegistrationRecord[]> => {
  const all = await ctx.deps.repos.registrations.listByCategory(tournamentId, categoryId);
  const eligible = all.filter((r) => ELIGIBLE.includes(r.status));
  let chosen = eligible;
  if (requested && requested.length > 0) {
    const byId = new Map(eligible.map((r) => [r.id, r]));
    const missing = requested.filter((id) => !byId.has(id));
    if (missing.length > 0) {
      throw errors.unprocessable('REGISTRATION_NOT_ELIGIBLE', `Registrations must be approved or checked in for this category: ${missing.join(', ')}.`);
    }
    chosen = requested.map((id) => byId.get(id) as RegistrationRecord);
  }
  if (chosen.length < 2) throw errors.unprocessable('NOT_ENOUGH_PARTICIPANTS', 'At least 2 approved registrations are needed to generate a bracket.');
  return chosen;
};

const insertParticipants = (session: BracketSession, tournamentKey: string, ordered: readonly { id: string; seed?: number | null }[], seeded: boolean): number[] => {
  const base = session.store.nextIds.participant;
  const ids = ordered.map((_, index) => base + index + 1);
  session.store.insert(
    'participant',
    ordered.map((reg, index) => ({ id: ids[index], tournament_id: tournamentKey, name: reg.id, seed: seeded && typeof reg.seed === 'number' ? reg.seed : null })),
  );
  return ids;
};

const createStage = async (
  session: BracketSession,
  input: { tournamentKey: string; name: string; type: StageType; seeding: (BracketId | null)[]; seedOrdering: SeedOrdering[]; groupCount?: number; grandFinal?: 'double' },
): Promise<string> => {
  const manager = session.manager();
  const stage = await manager.create.stage({
    tournamentId: input.tournamentKey,
    name: input.name,
    type: input.type,
    seedingIds: input.seeding,
    settings: {
      seedOrdering: input.seedOrdering,
      ...(input.groupCount ? { groupCount: input.groupCount } : {}),
      ...(input.grandFinal ? { grandFinal: input.grandFinal } : {}),
    },
  });
  const stageId = String(stage.id);
  const matchCount = session.store.records('match').filter((m) => String(m.stage_id) === stageId).length;
  if (matchCount > MAX_MATCHES_PER_SCOPE) {
    throw errors.unprocessable('BRACKET_TOO_LARGE', `A stage of ${matchCount} matches exceeds the ${MAX_MATCHES_PER_SCOPE}-match limit of synchronous generation.`);
  }
  return stageId;
};

// ------------------------------------------------------------------ commit helpers

interface CommitExtras {
  readonly category?: { current: CategoryRecord; changes: CategoryBracketFields };
  readonly audit: Parameters<typeof commandAudit>[2];
  readonly extra?: (tx: Transaction) => void;
  readonly response?: (tx: Transaction) => void;
}

const commitSession = async (ctx: RequestContext, session: BracketSession, extras: CommitExtras, generated: boolean): Promise<void> => {
  const now = ctx.now.toISOString();
  await session.commit({
    now,
    opId: ctx.deps.ids.next(),
    generatedBy: generated ? actorOf(ctx).actorId : undefined,
    decorate: (tx) => {
      if (extras.category) {
        ctx.deps.repos.categories.updateInTransaction(tx, extras.category.current, extras.category.changes, now, () =>
          errors.conflict('CATEGORY_CHANGED', 'The category changed concurrently; retry.'),
        );
      }
      tx.put(commandAudit(ctx, session.tournamentId, extras.audit));
      extras.extra?.(tx);
      extras.response?.(tx);
    },
  });
};

const started = (ms: MatchStateRecord): boolean => ms.status === 'in_progress' || (isFinal(ms.status) && ms.bye !== true);

type UsedStages = Readonly<Record<string, readonly string[]>>;

/**
 * The used mark of a level-bracket write on the category scope header (spec 04 decision 11): set with the header
 * version moved, IF the header is still the one read, so a pool correction that ranked the pool before it fails and
 * retries. Null when the mark does not change.
 */
const categoryUsedMark = async (ctx: RequestContext, tournamentId: string, categoryId: string, change: (used: UsedStages) => UsedStages): Promise<((tx: Transaction) => void) | null> => {
  const key = bracketKeys.meta(tournamentId, scopeOf(categoryId));
  const header = await ctx.deps.table.get(key, { consistent: true });
  if (!header) return null;
  const used = (header.usedStages ?? {}) as UsedStages;
  const next = change(used);
  if (JSON.stringify(next) === JSON.stringify(used)) return null;
  return (tx) =>
    tx.update(
      key,
      'SET #used = :used, #ver = #ver + :one, #updatedAt = :now',
      { condition: '#ver = :read AND #state = :ready', names: { '#used': 'usedStages', '#ver': 'ver', '#updatedAt': 'updatedAt', '#state': 'state' }, values: { ':used': next, ':one': 1, ':now': ctx.now.toISOString(), ':read': header.ver, ':ready': 'ready' } },
      () => errors.conflict('CATEGORY_CHANGED', 'The pool results changed while the bracket was generated; retry.'),
    );
};

// ------------------------------------------------------------------ category brackets

export interface GenerateInput {
  readonly tournamentId: string;
  readonly categoryId: string;
  readonly request: GenerationRequest;
  readonly respond: (bracket: Bracket) => (tx: Transaction) => void;
}

const buildCategoryStage = async (ctx: RequestContext, session: BracketSession, category: CategoryRecord, request: GenerationRequest): Promise<CategoryBracketFields> => {
  const registrations = await eligibleRegistrations(ctx, session.tournamentId, category.id, request.registrationIds);
  const format = request.format ?? (category.format as Exclude<CategoryRecord['format'], 'league_session'>);
  const rng = rngFor(request.rngSeed);
  const seeded = request.seedingEnabled ?? category.seedingEnabled;
  const ranked = sortRegistrationsBySeed(
    registrations.map((r) => ({ id: r.id, seed: seeded ? r.seed : null })),
    rng,
  );
  const tournamentKey = bracketTournamentId(category.id, null);

  if (format === 'pool_to_elimination') {
    const teamsPerPool = request.teamsPerPool ?? category.teamsPerPool ?? 4;
    const groupCount = request.poolGroupCount ?? calculatePoolGroupCount(ranked.length, teamsPerPool);
    const method = request.poolSeedingMethod ?? category.poolSeedingMethod ?? 'serpentine';
    const ordered = orderRegistrationsForPool(ranked, method, groupCount, rng);
    const ids = insertParticipants(session, tournamentKey, ordered, seeded);
    const slots = request.poolGroupCount ? Math.ceil(ids.length / groupCount) * groupCount : groupCount * teamsPerPool;
    const seeding: (number | null)[] = [...ids];
    while (seeding.length < slots) seeding.push(null);
    const stageId = await createStage(session, {
      tournamentKey,
      name: `${category.name} - Pool Play`,
      type: 'round_robin',
      seeding,
      seedOrdering: ['groups.effort_balanced'],
      groupCount,
    });
    return {
      status: 'active',
      stageId,
      poolStageId: stageId,
      eliminationStageId: null,
      poolPhase: 'pool',
      poolGroupCount: groupCount,
      poolQualifiersPerGroup: request.poolQualifiersPerGroup ?? category.poolQualifiersPerGroup ?? 2,
      poolQualifiedRegistrationIds: [],
    };
  }

  const ids = insertParticipants(session, tournamentKey, ranked, seeded);
  const roundRobin = format === 'round_robin';
  const seeding = roundRobin ? createSequentialSeeding(ids.length).map((i) => ids[i - 1]) : createSeedingArray(ids.length).map((i) => (i === null ? null : ids[i - 1]));
  const stageId = await createStage(session, {
    tournamentKey,
    name: category.name,
    type: format,
    seeding,
    seedOrdering: roundRobin ? ['groups.effort_balanced'] : ['inner_outer'],
    groupCount: roundRobin ? (request.poolGroupCount ?? 1) : undefined,
    grandFinal: format === 'double_elimination' ? 'double' : undefined,
  });
  return { status: 'active', stageId, poolStageId: null, eliminationStageId: null, poolPhase: null, poolGroupCount: null, poolQualifiersPerGroup: null, poolQualifiedRegistrationIds: [] };
};

export const generateCategoryBracket = async (ctx: RequestContext, input: GenerateInput, options: { regenerate: boolean }): Promise<Bracket> => {
  const now = ctx.now.toISOString();
  return withScopeRetry(async () => {
    const category = await loadCategoryOr404(ctx, input.tournamentId, input.categoryId);
    const session = await BracketSession.loadForWrite(ctx.deps.table, input.tournamentId, scopeOf(input.categoryId), now);
    session.assertReady(now, { allowExpiredLease: true });
    let released: MatchStateRecord[] = [];
    if (options.regenerate) {
      if ((category.format !== 'pool_to_elimination' && (input.request.format ?? category.format) !== 'pool_to_elimination') || !category.poolStageId) {
        throw errors.conflict('NO_POOL_STAGE', 'Only a pool stage can be regenerated.');
      }
      if (category.eliminationStageId || session.matchStates().some(started)) {
        throw errors.conflict('POOL_PLAY_STARTED', 'Pool play has started; pools can no longer be regenerated.');
      }
      released = session.matchStates().filter(holdsFloor);
      const manager = session.manager();
      for (const stage of [...session.store.records('stage')]) await manager.delete.stage(stage.id);
      session.store.delete('participant');
    } else if (session.hasBracket) {
      throw errors.conflict('BRACKET_EXISTS', 'A bracket already exists for this category. Delete it first.');
    }
    const changes = await buildCategoryStage(ctx, session, category, input.request);
    syncMatchStates(session, { now, ids: ctx.deps.ids });
    const bracket = projectedBracket(session, ctx);
    await commitSession(
      ctx,
      session,
      {
        category: { current: category, changes },
        audit: {
          action: options.regenerate ? 'bracket.pools_regenerated' : 'bracket.generated',
          entityType: 'category',
          entityId: category.id,
          description: `${options.regenerate ? 'Regenerated pools' : 'Generated bracket'} for ${category.name} (${bracket.matches.length} matches).`,
        },
        extra: await releaseHeld(ctx, input.tournamentId, session, released),
        response: input.respond(bracket),
      },
      true,
    );
    return bracket;
  });
};

const loadCategoryOr404 = async (ctx: RequestContext, tournamentId: string, categoryId: string, options: { league?: boolean } = {}): Promise<CategoryRecord> => {
  const category = await ctx.deps.repos.categories.get(tournamentId, categoryId);
  if (!category) throw errors.notFound('CATEGORY_NOT_FOUND', 'Category not found.');
  // Spec 05: a league session's category is changed through the league routes only.
  if (category.format === 'league_session' && !options.league) throw errors.conflict('LEAGUE_CATEGORY', 'This category belongs to a league session; use the league routes.');
  return category;
};

export const deleteCategoryBracket = async (
  ctx: RequestContext,
  input: { tournamentId: string; categoryId: string; force: boolean; respond: (tx: Transaction) => void },
): Promise<void> => {
  const now = ctx.now.toISOString();
  await withScopeRetry(async () => {
    const category = await loadCategoryOr404(ctx, input.tournamentId, input.categoryId);
    const session = await BracketSession.loadForWrite(ctx.deps.table, input.tournamentId, scopeOf(input.categoryId), now);
    if (!session.hasBracket) throw errors.notFound('BRACKET_NOT_FOUND', 'No bracket has been generated.');
    session.assertReady(now, { allowExpiredLease: true });
    if (ctx.ifMatch !== null && ctx.ifMatch !== session.version) throw errors.preconditionFailed('The bracket changed since it was read.');
    const levels = await ctx.deps.repos.levels.list(input.tournamentId, input.categoryId);
    if (levels.some((l) => l.stageId)) throw errors.conflict('LEVEL_BRACKETS_EXIST', 'Delete the level brackets of this category first.');
    if (!input.force && session.matchStates().some((ms) => ms.status === 'in_progress')) {
      throw errors.conflict('MATCHES_IN_PROGRESS', 'Matches of this bracket are in progress. Pass force=true to delete anyway.');
    }
    const released = session.matchStates().filter(holdsFloor);
    for (const table of ['match_game', 'match', 'round', 'group', 'stage', 'participant'] as const) session.store.delete(table);
    syncMatchStates(session, { now, ids: ctx.deps.ids });
    await commitSession(
      ctx,
      session,
      {
        category: {
          current: category,
          changes: { status: 'setup', stageId: null, poolStageId: null, eliminationStageId: null, poolPhase: null, poolGroupCount: null, poolQualifiersPerGroup: null, poolQualifiedRegistrationIds: [] },
        },
        audit: { action: 'bracket.deleted', entityType: 'category', entityId: category.id, description: `Deleted the bracket of ${category.name}.`, metadata: { force: input.force } },
        extra: await releaseHeld(ctx, input.tournamentId, session, released),
        response: input.respond,
      },
      false,
    );
  });
};

// ------------------------------------------------------------------ pools: ranking, cut, elimination

export interface PoolRanking {
  readonly pools: PoolSummary[];
  readonly participants: PoolLevelParticipant[];
  readonly pendingMatches: number;
  readonly poolLabelById: Map<string, string>;
  /** Finished and pending pool matches by registration id (head-to-head for the tie check). */
  readonly matches: PoolStandingsMatch[];
}

/** Pool standings from the bracket records and MatchStates of the pool stage (packages/domain ranking). */
export const rankPoolStage = async (ctx: RequestContext, session: BracketSession, poolStageId: string): Promise<PoolRanking> => {
  const store = session.store;
  // The domain ranking keys participants by number; migrated brackets carry Firestore string ids (B-01), so each
  // participant gets a numeric alias (its position) for the ranking only.
  const alias = new Map(store.records('participant').map((p, index) => [String(p.id), index]));
  const aliased = (opponent: unknown): unknown => {
    if (!opponent || typeof opponent !== 'object') return opponent;
    const { id } = opponent as { id?: unknown };
    return id === null || id === undefined ? opponent : { ...opponent, id: alias.get(String(id)) ?? null };
  };
  const matches = store
    .records('match')
    .filter((m) => String(m.stage_id) === poolStageId)
    .map((m) => ({ ...m, opponent1: aliased(m.opponent1), opponent2: aliased(m.opponent2) })) as unknown as PoolStoredMatch[];
  const rounds = store.records('round').filter((r) => String(r.stage_id) === poolStageId).map((r) => ({ id: r.id, group_id: r.group_id as number }));
  const groups = store.records('group').filter((g) => String(g.stage_id) === poolStageId).map((g) => ({ id: g.id, number: num(g.number) }));
  const participantById = new Map<number, string>(store.records('participant').map((p, index) => [index, String(p.name)]));
  const scores = new Map<string, PoolStoredScore>(
    session.matchStates().map((ms) => [ms.bracketMatchId, { id: ms.bracketMatchId, status: ms.status, winnerId: ms.winnerId ?? undefined, scores: ms.scores }]),
  );
  const summary = buildPoolSummaries(matches, rounds, groups, participantById);
  const resolved = buildResolvedPoolMatches(matches, scores, participantById);
  const registrationIds = new Set(participantById.values());
  const registrations = (await ctx.deps.repos.registrations.listByCategory(session.tournamentId, session.categoryId)).filter((r) => registrationIds.has(r.id));
  const players = await ctx.deps.repos.players.list(session.tournamentId);
  const participants = rankPools(
    registrations.map((r) => ({ id: r.id, teamName: r.teamName, playerId: r.playerId, seed: r.seed ?? undefined })),
    players.map((p) => ({ id: p.id, firstName: p.firstName, lastName: p.lastName })),
    summary.pools,
    summary.participantPoolByRegistrationId,
    resolved.matches,
    summary.poolLabelById,
  );
  return { pools: summary.pools, participants, pendingMatches: resolved.pendingMatches, poolLabelById: summary.poolLabelById, matches: resolved.matches };
};

export interface CutInput {
  readonly mode?: QualifierCutMode;
  readonly count?: number;
  readonly perPool?: number;
}

const applyCut = (
  category: CategoryRecord,
  ranking: PoolRanking,
  input: CutInput,
): { mode: QualifierCutMode; advancing: PoolLevelParticipant[]; ties: QualifierTie[] } => {
  const mode = input.mode ?? category.qualifierCutMode ?? 'top_n_per_pool';
  const count =
    mode === 'top_n_per_pool'
      ? (input.perPool ?? input.count ?? category.poolQualifiersPerGroup ?? 2)
      : (input.count ?? category.qualifierCount ?? nearestBracketSize(ranking.participants.length));
  const advancing = computeEliminationPreview(ranking.participants, count, mode).advancing;
  // PD-3: teams level on every tie-break across the cut need the organizer (only final standings count), in every cut
  // mode (R-03): a pool tie the cut splits, and for the global cuts a tie across pools at the cut line.
  const ties = ranking.pendingMatches === 0 ? findQualifierCutTies(ranking.participants, ranking.matches, mode, count) : [];
  return { mode, advancing, ties };
};

const poolStageOf = (category: CategoryRecord): string => {
  if (category.format !== 'pool_to_elimination' || !category.poolStageId) throw errors.conflict('NO_POOL_STAGE', 'Generate pool play first.');
  return category.poolStageId;
};

export const previewPoolCut = async (ctx: RequestContext, tournamentId: string, categoryId: string, input: CutInput): Promise<Schema<'PoolCutPreview'>> => {
  const category = await loadCategoryOr404(ctx, tournamentId, categoryId);
  const session = await BracketSession.load(ctx.deps.table, tournamentId, scopeOf(categoryId));
  const ranking = await rankPoolStage(ctx, session, poolStageOf(category));
  const { mode, advancing, ties } = applyCut(category, ranking, input);
  const qualified = new Set(advancing.map((p) => p.registrationId));
  return {
    categoryId,
    poolsComplete: ranking.pendingMatches === 0,
    mode,
    qualifierCount: advancing.length,
    pools: ranking.pools.map((pool) => ({
      poolId: pool.id,
      label: ranking.poolLabelById.get(pool.id) ?? pool.label,
      standings: ranking.participants
        .filter((p) => p.poolId === pool.id)
        .sort((a, b) => a.poolRank - b.poolRank)
        .map((p) => ({
          rank: p.poolRank,
          name: p.participantName,
          mp: p.matchPoints,
          wins: p.matchesWon,
          losses: p.matchesLost,
          setWins: p.gamesWon,
          setLosses: p.gamesLost,
          ptsFor: p.pointsFor,
          ptsAgainst: p.pointsAgainst,
          pointsDiff: p.pointDifference,
          registrationId: p.registrationId,
          poolId: p.poolId,
          poolLabel: p.poolLabel,
          poolRank: p.poolRank,
          globalRank: p.globalRank,
          qualified: qualified.has(p.registrationId),
        })),
    })),
    qualifiedRegistrationIds: advancing.map((p) => p.registrationId),
    ties: ties.map((t) => ({ poolId: t.poolId, label: t.poolLabel, places: t.places, registrationIds: t.registrationIds })),
  };
};

export const generateEliminationFromPool = async (
  ctx: RequestContext,
  input: { tournamentId: string; categoryId: string; request: Schema<'EliminationFromPoolRequest'>; respond: (bracket: Bracket) => (tx: Transaction) => void },
): Promise<Bracket> => {
  const now = ctx.now.toISOString();
  return withScopeRetry(async () => {
    const category = await loadCategoryOr404(ctx, input.tournamentId, input.categoryId);
    const poolStageId = poolStageOf(category);
    if (category.eliminationStageId) throw errors.conflict('ELIMINATION_EXISTS', 'The elimination stage already exists. Delete it first.');
    // Elimination play lives either in the category scope or in level scopes, never both (CP-032).
    if ((await ctx.deps.repos.levels.list(input.tournamentId, input.categoryId)).some((l) => l.stageId)) {
      throw errors.conflict('LEVEL_BRACKETS_EXIST', 'Delete the level brackets before generating a category elimination stage.');
    }
    const session = await BracketSession.loadForWrite(ctx.deps.table, input.tournamentId, scopeOf(input.categoryId), now);
    session.assertReady(now);
    const ranking = await rankPoolStage(ctx, session, poolStageId);
    if (ranking.pendingMatches > 0 && !input.request.allowIncompletePools) {
      throw errors.conflict('POOLS_INCOMPLETE', `Pool play is not complete: ${ranking.pendingMatches} match(es) pending.`);
    }
    const { request } = input;
    const { advancing, ties } = applyCut(category, ranking, { mode: request.qualifierCutMode, count: request.qualifierCount, perPool: request.qualifiersPerPool });
    // PD-3: an unbreakable tie for a qualifying place blocks the draw until the organizer chooses or draws lots.
    const resolutions: TieResolution[] = (request.tieResolutions ?? []).map((r) => ({ poolId: r.poolId, advancingRegistrationIds: [...r.advancingRegistrationIds], method: r.method }));
    for (const tie of ties) {
      const problem = tieResolutionProblem(tie, resolutions.find((r) => r.poolId === tie.poolId));
      if (problem) throw errors.conflict('UNRESOLVED_POOL_TIE', problem);
    }
    const settled = ties.flatMap((tie) => {
      const resolution = resolutions.find((r) => r.poolId === tie.poolId) as TieResolution;
      return [{ poolId: tie.poolId, poolLabel: tie.poolLabel, tiedRegistrationIds: tie.registrationIds, advancingRegistrationIds: resolution.advancingRegistrationIds, method: resolution.method }];
    });
    // Seeding is built on numeric positions (packages/domain) and mapped back to the stored participant ids, which
    // are Firestore strings in a migrated scope (B-01).
    const storedParticipants = session.store.records('participant');
    const participantIdByRegistration = new Map(storedParticipants.map((p, index) => [String(p.name), index]));
    const excluded = new Set(request.excludeRegistrationIds ?? []);
    const qualifiers = [...applyTieResolutions(advancing.map((p) => p.registrationId), ties, resolutions), ...(request.includeRegistrationIds ?? [])].filter(
      (id, index, all) => !excluded.has(id) && all.indexOf(id) === index,
    );
    const unknown = qualifiers.filter((id) => !participantIdByRegistration.has(id));
    if (unknown.length > 0) throw errors.unprocessable('REGISTRATION_NOT_IN_POOLS', `Not a pool participant: ${unknown.join(', ')}.`);
    if (qualifiers.length < 2) throw errors.unprocessable('NOT_ENOUGH_QUALIFIERS', 'At least 2 qualifiers are needed for an elimination stage.');
    const format = request.eliminationFormat ?? 'single_elimination';
    // T-08: the draw crosses pools (A1 v B2, B1 v A2; runners-up in the other half from their pool's winner). A
    // qualifier without a pool ranking (an unranked manual inclusion) is seeded after everyone else.
    const ranked = drawEntriesFor(qualifiers, ranking.participants, ties, resolutions);
    const rankedIds = new Set(ranked.map((e) => e.registrationId));
    const entries: DrawEntry[] = [
      ...ranked,
      ...qualifiers
        .filter((id) => !rankedIds.has(id))
        .map((id, index) => ({ registrationId: id, poolId: `unranked-${id}`, poolRank: Number.MAX_SAFE_INTEGER, globalRank: index })),
    ];
    const slots = crossPoolDraw(entries, format === 'playoff_8' ? { bracketSize: 8 } : {});
    const seeding = slots.map((registrationId) =>
      registrationId === null ? null : storedParticipants[participantIdByRegistration.get(registrationId) as number].id,
    );
    const stageId = await createStage(session, {
      tournamentKey: bracketTournamentId(category.id, null),
      name: `${category.name} - Elimination`,
      type: format === 'double_elimination' ? 'double_elimination' : 'single_elimination',
      seeding,
      // The slots are already arranged by crossPoolDraw.
      seedOrdering: ['natural'],
      grandFinal: format === 'double_elimination' ? 'double' : undefined,
    });
    syncMatchStates(session, { now, ids: ctx.deps.ids });
    // The pool results are now used by this draw (spec 04 decision 11).
    session.setUsedStages(withDraw(session.usedStages, poolStageId, elimDrawId(String(stageId))));
    const bracket = projectedBracket(session, ctx);
    await commitSession(
      ctx,
      session,
      {
        category: {
          current: category,
          changes: {
            stageId,
            eliminationStageId: stageId,
            poolPhase: 'elimination',
            poolQualifiedRegistrationIds: qualifiers,
            poolCompletedAt: ranking.pendingMatches === 0 ? now : null,
          },
        },
        audit: {
          action: 'bracket.elimination_generated',
          entityType: 'category',
          entityId: category.id,
          description: [
            `Generated the elimination stage of ${category.name} with ${qualifiers.length} qualifiers.`,
            ...settled.map((t) => `${t.poolLabel} tie: ${t.method === 'lots' ? 'drawn by lot' : 'chosen by organizer'}.`),
          ].join(' '),
          metadata: { qualifierCutMode: request.qualifierCutMode, qualifiers, ...(settled.length > 0 ? { tieResolutions: settled } : {}) },
        },
        response: input.respond(bracket),
      },
      true,
    );
    return bracket;
  });
};

export const deleteEliminationStage = async (ctx: RequestContext, input: { tournamentId: string; categoryId: string; respond: (tx: Transaction) => void }): Promise<void> => {
  const now = ctx.now.toISOString();
  await withScopeRetry(async () => {
    const category = await loadCategoryOr404(ctx, input.tournamentId, input.categoryId);
    if (!category.eliminationStageId) throw errors.notFound('ELIMINATION_NOT_FOUND', 'This category has no elimination stage.');
    const stageId = category.eliminationStageId;
    const session = await BracketSession.loadForWrite(ctx.deps.table, input.tournamentId, scopeOf(input.categoryId), now);
    session.assertReady(now, { allowExpiredLease: true });
    const stageMatches = session.matchStates().filter((ms) => ms.stageId === stageId);
    if (stageMatches.some(started)) throw errors.conflict('MATCHES_IN_PROGRESS', 'Elimination matches have started; correct or reset them first.');
    const stage = session.store.records('stage').find((s) => String(s.id) === stageId);
    if (stage) await session.manager().delete.stage(stage.id);
    syncMatchStates(session, { now, ids: ctx.deps.ids });
    session.setUsedStages(withoutDraw(session.usedStages, elimDrawId(stageId)));
    await commitSession(
      ctx,
      session,
      {
        category: { current: category, changes: { stageId: category.poolStageId ?? null, eliminationStageId: null, poolPhase: 'pool', poolQualifiedRegistrationIds: [], poolCompletedAt: null } },
        audit: { action: 'bracket.elimination_deleted', entityType: 'category', entityId: category.id, description: `Deleted the elimination stage of ${category.name}.` },
        extra: await releaseHeld(ctx, input.tournamentId, session, stageMatches),
        response: input.respond,
      },
      false,
    );
  });
};

// ------------------------------------------------------------------ level brackets

/** Level-bracket writes refuse while generateLevels holds the levels lease on the category (it batch-writes levels). */
const levelsNotBusy = (tx: Transaction, tournamentId: string, categoryId: string, now: string): void => {
  tx.conditionCheck(keys.category(tournamentId, categoryId), { condition: levelsLeaseFree.condition, names: { ...levelsLeaseFree.names }, values: { ':levelsNow': now } }, () =>
    errors.conflict('LEVELS_BUSY', 'The levels of this category are being generated; retry shortly.'),
  );
};

export const generateLevelBracket = async (
  ctx: RequestContext,
  input: { tournamentId: string; categoryId: string; levelId: string; respond: (bracket: Bracket) => (tx: Transaction) => void },
): Promise<Bracket> => {
  const now = ctx.now.toISOString();
  const { levels } = ctx.deps.repos;
  return withScopeRetry(async () => {
    const category = await loadCategoryOr404(ctx, input.tournamentId, input.categoryId);
    if (category.eliminationStageId) throw errors.conflict('ELIMINATION_EXISTS', 'Delete the category elimination stage before generating level brackets.');
    const level = await levels.get(input.tournamentId, input.categoryId, input.levelId);
    if (!level) throw errors.notFound('LEVEL_NOT_FOUND', 'Level not found.');
    const assignments = (await levels.assignments(input.tournamentId, input.categoryId))
      .filter((a) => a.levelId === level.id)
      .sort((a, b) => (a.levelSeed ?? a.globalRank ?? 0) - (b.levelSeed ?? b.globalRank ?? 0) || a.registrationId.localeCompare(b.registrationId));
    if (assignments.length < 2) throw errors.unprocessable('NOT_ENOUGH_PARTICIPANTS', 'A level bracket needs at least 2 assigned registrations.');
    const session = await BracketSession.loadForWrite(ctx.deps.table, input.tournamentId, scopeOf(input.categoryId, level.id), now);
    session.assertReady(now, { allowExpiredLease: true });
    if (session.hasBracket) throw errors.conflict('BRACKET_EXISTS', 'This level already has a bracket. Delete it first.');
    const tournamentKey = bracketTournamentId(input.categoryId, level.id);
    const ids = insertParticipants(session, tournamentKey, assignments.map((a, index) => ({ id: a.registrationId, seed: index + 1 })), true);
    const seeding = createSeedingArrayWithExistingOrder(ids, level.eliminationFormat === 'playoff_8' ? 8 : undefined) as (number | null)[];
    const stageId = await createStage(session, {
      tournamentKey,
      name: level.name,
      type: level.eliminationFormat === 'double_elimination' ? 'double_elimination' : 'single_elimination',
      seeding,
      seedOrdering: ['inner_outer'],
      grandFinal: level.eliminationFormat === 'double_elimination' ? 'double' : undefined,
    });
    syncMatchStates(session, { now, ids: ctx.deps.ids });
    const mark = category.poolStageId ? await categoryUsedMark(ctx, input.tournamentId, input.categoryId, (used) => withDraw(used, category.poolStageId as string, levelsDrawId(input.categoryId))) : null;
    const bracket = projectedBracket(session, ctx);
    await commitSession(
      ctx,
      session,
      {
        audit: { action: 'bracket.level_generated', entityType: 'level', entityId: level.id, description: `Generated the ${level.name} bracket (${bracket.matches.length} matches).` },
        extra: (tx) => {
          levelsNotBusy(tx, input.tournamentId, input.categoryId, now);
          tx.update(levels.levelKey(level), 'SET stageId = :stage, updatedAt = :now', { condition: 'attribute_exists(PK)', values: { ':stage': stageId, ':now': now } });
          mark?.(tx);
        },
        response: input.respond(bracket),
      },
      true,
    );
    return bracket;
  });
};

export const deleteLevelBracket = async (ctx: RequestContext, input: { tournamentId: string; categoryId: string; levelId: string; respond: (tx: Transaction) => void }): Promise<void> => {
  const now = ctx.now.toISOString();
  const { levels } = ctx.deps.repos;
  await withScopeRetry(async () => {
    const level = await levels.get(input.tournamentId, input.categoryId, input.levelId);
    if (!level) throw errors.notFound('LEVEL_NOT_FOUND', 'Level not found.');
    const session = await BracketSession.loadForWrite(ctx.deps.table, input.tournamentId, scopeOf(input.categoryId, level.id), now);
    if (!session.hasBracket) throw errors.notFound('BRACKET_NOT_FOUND', 'This level has no bracket.');
    session.assertReady(now, { allowExpiredLease: true });
    if (session.matchStates().some((ms) => ms.status === 'in_progress')) throw errors.conflict('MATCHES_IN_PROGRESS', 'Matches of this level are in progress.');
    const released = session.matchStates().filter(holdsFloor);
    for (const table of ['match_game', 'match', 'round', 'group', 'stage', 'participant'] as const) session.store.delete(table);
    syncMatchStates(session, { now, ids: ctx.deps.ids });
    const release = await releaseHeld(ctx, input.tournamentId, session, released);
    // The last level bracket of the category clears the used mark (spec 04 decision 11).
    const others = (await levels.list(input.tournamentId, input.categoryId)).filter((l) => l.id !== level.id && l.stageId);
    const mark = others.length === 0 ? await categoryUsedMark(ctx, input.tournamentId, input.categoryId, (used) => withoutDraw(used, levelsDrawId(input.categoryId))) : null;
    await commitSession(
      ctx,
      session,
      {
        audit: { action: 'bracket.level_deleted', entityType: 'level', entityId: level.id, description: `Deleted the ${level.name} bracket.` },
        extra: (tx) => {
          release(tx);
          levelsNotBusy(tx, input.tournamentId, input.categoryId, now);
          tx.update(levels.levelKey(level), 'SET updatedAt = :now REMOVE stageId', { condition: 'attribute_exists(PK)', values: { ':now': now } });
          mark?.(tx);
        },
        response: input.respond,
      },
      false,
    );
  });
};


// ------------------------------------------------------------------ league fixtures (spec 05 decision 5)

/**
 * Adds one two-entry single-elimination stage (a league fixture) to a category scope: brackets-manager gives one
 * normal match with no downstream. Idempotent by stage name: a stage that exists is kept. Returns the match id.
 */
export const addFixtureStage = async (
  ctx: RequestContext,
  input: { tournamentId: string; categoryId: string; name: string; registrationIds: readonly [string, string]; fixture?: { key: string; group: number } },
): Promise<string> => {
  const now = ctx.now.toISOString();
  return withScopeRetry(async () => {
    const category = await loadCategoryOr404(ctx, input.tournamentId, input.categoryId, { league: true });
    const session = await BracketSession.loadForWrite(ctx.deps.table, input.tournamentId, scopeOf(input.categoryId), now);
    session.assertReady(now, { allowExpiredLease: true });
    const matchOfStage = (stageId: string): string | undefined =>
      session.matchStates().find((ms) => session.store.records('match').some((m) => String(m.stage_id) === stageId && String(m.id) === String(ms.bracketMatchId)))?.apiMatchId;
    const existing = session.store.records('stage').find((s) => s.name === input.name);
    if (existing) {
      const found = matchOfStage(String(existing.id));
      // A Query is isolated per item, not per transaction: a concurrent creator's commit can show its stage before its
      // match. Treat that torn read as a lost race and load again.
      if (!found) throw new TransactionConflictError(-1, ['fixture stage read before its match']);
      return found;
    }
    const tournamentKey = bracketTournamentId(category.id, null);
    const ids = insertParticipants(session, tournamentKey, input.registrationIds.map((id) => ({ id })), false);
    const stageId = await createStage(session, { tournamentKey, name: input.name, type: 'single_elimination', seeding: ids, seedOrdering: ['natural'] });
    syncMatchStates(session, { now, ids: ctx.deps.ids });
    const matchId = matchOfStage(stageId) as string;
    const created = session.matchStates().find((ms) => ms.apiMatchId === matchId);
    if (created && input.fixture) session.setMatchState({ ...created, fixtureKey: input.fixture.key, fixtureGroup: input.fixture.group });
    await commitSession(
      ctx,
      session,
      {
        category: { current: category, changes: { status: 'active', stageId: category.stageId ?? stageId, poolStageId: null, eliminationStageId: null, poolPhase: null, poolGroupCount: null, poolQualifiersPerGroup: null, poolQualifiedRegistrationIds: [] } },
        audit: { action: 'league.fixture_created', entityType: 'category', entityId: category.id, description: `Created fixture ${input.name}.` },
      },
      true,
    );
    return matchId;
  });
};
