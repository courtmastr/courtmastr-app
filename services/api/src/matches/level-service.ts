// Level generation from pool results (pool position or global bands, packages/domain leveling). Level brackets are
// then generated per level through the bracket service (scope `S#<c>#<l>`).
import type { Schema } from '@courtmastr/api-types';
import { assignByGlobalBands, assignByPoolPosition, buildDefaultPoolMappings, getSuggestedGlobalBands, recommendMode } from '@courtmastr/domain';
import type { RequestContext } from '../context';
import type { LevelAssignmentRecord, LevelConfigRecord, LevelRecord } from '../data/repositories';
import { LEVELS_LOCK_ATTRIBUTE, levelsLeaseFree } from '../data/repositories/workspace';
import { bracketKeys, scopeOf } from '../data/bracket/scope';
import { keys } from '../data/keys';
import { transaction, type Transaction } from '../data/transaction';
import { errors } from '../http/problem';
import { BracketSession } from './bracket-session';
import { rankPoolStage } from './bracket-service';
import { actorOf, commandAudit, loadCategory } from './support';

type LevelPlan = Schema<'LevelPlan'>;
const LEVELS_LEASE_SECONDS = 120;
type LevelRequest = Schema<'LevelGenerationRequest'>;

const defined = <T extends object>(value: T): T => Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;

export const levelToApi = (level: LevelRecord): Schema<'LevelDefinition'> =>
  defined({
    id: level.id,
    name: level.name,
    order: level.order,
    eliminationFormat: level.eliminationFormat,
    participantCount: level.participantCount,
    stageId: level.stageId ?? null,
    createdAt: level.createdAt,
    updatedAt: level.updatedAt,
  });

export const assignmentToApi = (a: LevelAssignmentRecord): Schema<'LevelAssignment'> =>
  defined({
    id: a.id,
    registrationId: a.registrationId,
    levelId: a.levelId,
    levelName: a.levelName,
    sourceMode: a.sourceMode,
    poolId: a.poolId,
    poolLabel: a.poolLabel,
    poolRank: a.poolRank,
    globalRank: a.globalRank,
    levelSeed: a.levelSeed ?? null,
    overridden: a.overridden,
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
  });

export const generateLevels = async (ctx: RequestContext, tournamentId: string, categoryId: string, request: LevelRequest): Promise<{ plan: LevelPlan; commit: (decorate: (tx: Transaction) => void) => Promise<void> }> => {
  const now = ctx.now.toISOString();
  const { levels: repo } = ctx.deps.repos;
  const category = await loadCategory(ctx, tournamentId, categoryId);
  if (category.format === 'league_session') throw errors.conflict('LEAGUE_CATEGORY', 'This category belongs to a league session; use the league routes.');
  if (category.format !== 'pool_to_elimination' || !category.poolStageId) throw errors.unprocessable('POOL_STAGE_REQUIRED', 'Levels are generated from a completed pool stage.');
  // Elimination play lives either in the category scope or in level scopes, never both (CP-032).
  if (category.eliminationStageId) throw errors.conflict('ELIMINATION_EXISTS', 'Delete the elimination stage before generating levels.');
  if (request.levelNames.length !== request.levelCount) throw errors.unprocessable('LEVEL_NAMES_MISMATCH', 'levelNames must have exactly levelCount entries.');
  const existing = await repo.list(tournamentId, categoryId);
  if (existing.some((l) => l.stageId)) throw errors.conflict('LEVEL_BRACKETS_EXIST', 'Delete the level brackets before regenerating levels.');

  const session = await BracketSession.load(ctx.deps.table, tournamentId, scopeOf(categoryId));
  const ranking = await rankPoolStage(ctx, session, category.poolStageId);
  if (ranking.pendingMatches > 0) throw errors.conflict('POOLS_INCOMPLETE', `Pool play is not complete: ${ranking.pendingMatches} match(es) pending.`);

  // Level ids are stable by position across regenerations, so pool mappings can reference them.
  const levelIds = request.levelNames.map((_, index) => existing[index]?.id ?? ctx.deps.ids.next());
  const assignment =
    request.mode === 'pool_position'
      ? (() => {
          const mappings = request.poolMappings ?? buildDefaultPoolMappings(ranking.pools, levelIds);
          const unknown = mappings.flatMap((m) => [m.rank1LevelId, m.rank2LevelId, m.rank3PlusLevelId]).filter((l) => !levelIds.includes(l));
          if (unknown.length > 0) throw errors.unprocessable('UNKNOWN_LEVEL', `poolMappings reference unknown levels: ${[...new Set(unknown)].join(', ')}.`);
          return { result: assignByPoolPosition(ranking.participants, mappings), mappings, bands: undefined };
        })()
      : (() => {
          const bands = request.globalBands ?? getSuggestedGlobalBands(ranking.participants.length, request.levelCount);
          return { result: assignByGlobalBands(ranking.participants, bands, levelIds), mappings: undefined, bands };
        })();

  const levelRecords: LevelRecord[] = levelIds.map((id, index) => ({
    id,
    tournamentId,
    categoryId,
    name: request.levelNames[index],
    order: index + 1,
    eliminationFormat: request.eliminationFormats?.[index] ?? 'single_elimination',
    participantCount: assignment.result.countsByLevelId[id] ?? 0,
    stageId: null,
    createdAt: existing[index]?.createdAt ?? now,
    updatedAt: now,
  }));
  const seedCounter = new Map<string, number>();
  const assignments: LevelAssignmentRecord[] = ranking.participants
    .filter((p) => assignment.result.assignments.has(p.registrationId))
    .sort((a, b) => a.globalRank - b.globalRank)
    .map((p) => {
      const levelId = assignment.result.assignments.get(p.registrationId) as string;
      const seed = (seedCounter.get(levelId) ?? 0) + 1;
      seedCounter.set(levelId, seed);
      return {
        id: p.registrationId,
        tournamentId,
        categoryId,
        registrationId: p.registrationId,
        levelId,
        levelName: request.levelNames[levelIds.indexOf(levelId)],
        sourceMode: request.mode,
        poolId: p.poolId,
        poolLabel: p.poolLabel,
        poolRank: p.poolRank,
        globalRank: p.globalRank,
        levelSeed: seed,
        overridden: false,
        createdAt: now,
        updatedAt: now,
      };
    });
  const config: LevelConfigRecord = defined({
    mode: request.mode,
    levelCount: request.levelCount,
    levelNames: request.levelNames,
    recommendedMode: recommendMode(ranking.pools).mode,
    poolMappings: assignment.mappings,
    globalBands: assignment.bands,
    createdBy: actorOf(ctx).actorId,
    createdAt: now,
    updatedAt: now,
  });
  const plan: LevelPlan = {
    config: config as LevelPlan['config'],
    levels: levelRecords.map(levelToApi),
    assignments: assignments.map(assignmentToApi),
    dryRun: request.dryRun === true,
  };

  const commit = async (decorate: (tx: Transaction) => void): Promise<void> => {
    const items = [
      ...levelRecords.map((l) => ({ put: repo.levelItem(l) })),
      ...assignments.map((a) => ({ put: repo.assignmentItem(a) })),
      ...existing.slice(levelRecords.length).map((l) => ({ delete: repo.levelKey(l) })),
      ...(await repo.assignments(tournamentId, categoryId))
        .filter((a) => !assignment.result.assignments.has(a.registrationId))
        .map((a) => ({ delete: repo.assignmentKey(tournamentId, categoryId, a.registrationId) })),
      { put: repo.configItem(tournamentId, categoryId, config) },
    ];
    // Levels and assignments can exceed one transaction, so they are batch-written (idempotent puts keyed by id)
    // under a levels lease on the category, the bracket bulk-mode pattern (DDB 4.2):
    //   1. the finalize transaction is built first;
    //   2. one transaction takes the lease (category unchanged since the read, no live lease) together with the
    //      finalize's own conditions (idempotency record ...) and "no level has a bracket" checks, so a foreseeable
    //      finalize failure aborts before anything is written;
    //   3. while the lease is live, level-bracket generation/deletion and category bracket writes refuse
    //      (409 LEVELS_BUSY / CATEGORY_CHANGED), so nothing sets a level's stageId that the batch would overwrite;
    //   4. batch write, then the finalize (category fields, ver+1, REMOVE the lease IF it is still ours).
    const lock = { opId: ctx.deps.ids.next(), leaseUntil: new Date(Date.parse(now) + LEVELS_LEASE_SECONDS * 1000).toISOString() };
    const categoryKey = keys.category(tournamentId, categoryId);
    const finalize = transaction(ctx.deps.table);
    finalize.update(
      categoryKey,
      'SET #status = :status, #mode = :mode, #recommended = :recommended, #count = :count, #levelsVersion = :levelsVersion, #ver = #ver + :one, #updatedAt = :now REMOVE #lock',
      {
        condition: '#lock.#op = :op',
        names: {
          '#status': 'levelingStatus',
          '#mode': 'selectedLevelMode',
          '#recommended': 'recommendedLevelMode',
          '#count': 'levelCount',
          '#levelsVersion': 'levelsVersion',
          '#ver': 'ver',
          '#updatedAt': 'updatedAt',
          '#lock': LEVELS_LOCK_ATTRIBUTE,
          '#op': 'opId',
        },
        values: {
          ':status': 'generated',
          ':mode': request.mode,
          ':recommended': config.recommendedMode,
          ':count': request.levelCount,
          ':levelsVersion': (category.levelsVersion ?? 0) + 1,
          ':one': 1,
          ':now': now,
          ':op': lock.opId,
        },
      },
      () => errors.conflict('LEVELS_BUSY', 'Another operation took over the levels lease; retry.'),
    );
    // The levels are built from the pool as ranked above: a pool correction committed since then moved the category
    // scope header, and this generate is refused instead of recording levels from the old table (spec 04 decision 11).
    finalize.conditionCheck(bracketKeys.meta(tournamentId, scopeOf(categoryId)), { condition: '#ver = :rankedVer', names: { '#ver': 'ver' }, values: { ':rankedVer': session.version } }, () =>
      errors.conflict('POOL_CHANGED', 'A pool result changed while the levels were generated; generate them again.'),
    );
    finalize.put(commandAudit(ctx, tournamentId, { action: 'levels.generated', entityType: 'category', entityId: categoryId, description: `Generated ${request.levelCount} levels (${request.mode}).` }));
    decorate(finalize);

    const lease = transaction(ctx.deps.table);
    lease.update(
      categoryKey,
      'SET #levelsLock = :lock',
      {
        condition: `#ver = :expected AND ${levelsLeaseFree.condition}`,
        names: { '#ver': 'ver', ...levelsLeaseFree.names },
        values: { ':expected': category.ver, ':lock': lock, ':levelsNow': now },
      },
      () => errors.conflict('CATEGORY_CHANGED', 'The category changed concurrently or its levels are being generated; retry.'),
    );
    for (const level of existing) {
      lease.conditionCheck(repo.levelKey(level), { condition: 'attribute_not_exists(stageId) OR stageId = :noStage', values: { ':noStage': null } }, () =>
        errors.conflict('LEVEL_BRACKETS_EXIST', 'Delete the level brackets before regenerating levels.'),
      );
    }
    for (const check of finalize.conditionChecks().slice(1)) lease.raw(check.item, check.onConditionFailed);
    await lease.commit();
    await ctx.deps.table.batchWrite(items);
    await finalize.commit();
  };
  return { plan, commit };
};
