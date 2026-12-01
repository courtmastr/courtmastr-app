// Draft schedule generation (ARCH-05): the time-first scheduler of packages/domain runs here, server-side, and writes
// draft planned times onto MatchState items only. Publishing is a separate command (not part of E6).
// Later knockout rounds wait for their feeder matches (computeFeeders, T-09): a feeder on court counts as ending at
// now plus its remaining estimate, a finished one at its completion time.
import type { Schema } from '@courtmastr/api-types';
import { computeEpochs, computeFeeders, scheduleTimes, type FeederStageType, type SchedulableMatch } from '@courtmastr/domain';
import type { RequestContext } from '../context';
import { bracketKeys, scopeOf } from '../data/bracket/scope';
import { id, keys } from '../data/keys';
import { transaction } from '../data/transaction';
import { json, withIdempotency } from '../handler-support';
import { errors } from '../http/problem';
import type { ApiResponse } from '../http/types';
import { commitMatchWrites } from './courts';
import { listMatchStates } from './match-list';
import { andNotBulkLeased, fromMatchStateItem, isFinal, type MatchStateRecord } from './match-state';
import { commandAudit, loadCategory, loadTournament } from './support';
import { playersOf } from '../workspace/registrations';
import { venueOf } from '../workspace/venues';

type ScheduleRequest = Schema<'ScheduleGenerationRequest'>;
type ScheduleResult = Schema<'ScheduleResult'>;

const DEFAULT_DURATION_MINUTES = 30;
const DEFAULT_BUFFER_MINUTES = 5;
const DEFAULT_REST_MINUTES = 15;
/** Leave room in each transaction for the audit and idempotency items of the last chunk. */
const CHUNK = 95;

const numberSetting = (settings: Record<string, unknown> | undefined, name: string, fallback: number): number => {
  const value = settings?.[name];
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
};

interface Candidates {
  states: MatchStateRecord[];
  /** `${scope}#${stageId}` -> brackets-manager stage type. */
  stageTypes: Map<string, string>;
}

const stageKey = (scope: string, stageId: string): string => `${scope}#${stageId}`;

const loadCandidates = async (ctx: RequestContext, tournamentId: string, categoryId: string, levelIds: readonly string[] | undefined): Promise<Candidates> => {
  // Without levelIds every scope of the category (its own and each level's) is a candidate.
  const prefixes = levelIds && levelIds.length > 0 ? levelIds.map((l) => bracketKeys.scopePrefix(scopeOf(categoryId, l))) : [`S#${id(categoryId)}#`];
  const out: Candidates = { states: [], stageTypes: new Map() };
  for (const prefix of prefixes) {
    const items = await ctx.deps.table.queryAll({
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
      ExpressionAttributeValues: { ':pk': keys.bracketPartition(tournamentId), ':prefix': prefix },
      ConsistentRead: true,
    });
    for (const item of items) {
      if (item.type === 'MatchState') out.states.push(fromMatchStateItem(item));
      else if (item.type === 'BracketRecord' && item.table === 'stage') {
        const data = item.data as { id?: unknown; type?: unknown } | undefined;
        if (data && typeof data.type === 'string') out.stageTypes.set(stageKey(String(item.scope), String(data.id)), data.type);
      }
    }
  }
  return out;
};

const feederStageType = (type: string | undefined): FeederStageType =>
  type === 'single_elimination' || type === 'double_elimination' ? type : 'round_robin';

/** When a feeder that is not planned in this run ends: on court now, or already finished (BYEs never wait). */
const knownEnd = (ms: MatchStateRecord, now: Date, durationMinutes: number): Date | null => {
  if (ms.status === 'in_progress') {
    const estimate = ms.startedAt ? new Date(ms.startedAt).getTime() + durationMinutes * 60_000 : now.getTime() + durationMinutes * 60_000;
    return new Date(Math.max(now.getTime(), estimate));
  }
  if ((ms.status === 'completed' || ms.status === 'walkover') && !ms.bye && ms.completedAt) return new Date(ms.completedAt);
  return null;
};

export const generateSchedule = async (ctx: RequestContext, tournamentId: string, request: ScheduleRequest): Promise<ApiResponse> => {
  const now = ctx.now.toISOString();
  const tournament = await loadTournament(ctx, tournamentId);
  const start = new Date(request.startTime);
  const end = request.endTime ? new Date(request.endTime) : undefined;
  if (end && end.getTime() <= start.getTime()) throw errors.unprocessable('INVALID_TIME_WINDOW', 'endTime must be after startTime.');

  const courts = await ctx.deps.repos.courts.list(await venueOf(ctx, tournament));
  const byId = new Map(courts.map((c) => [c.id, c]));
  const unknown = request.courtIds.filter((id) => !byId.has(id));
  if (unknown.length > 0) throw errors.unprocessable('UNKNOWN_COURT', `Unknown courts: ${unknown.join(', ')}.`);
  const usable = request.courtIds.filter((id) => byId.get(id)?.status !== 'maintenance');
  if (usable.length === 0) throw errors.unprocessable('NO_USABLE_COURTS', 'Every selected court is in maintenance.');

  const candidates: MatchStateRecord[] = [];
  const stageTypes = new Map<string, string>();
  for (const categoryId of request.categoryIds) {
    await loadCategory(ctx, tournamentId, categoryId);
    const loaded = await loadCandidates(ctx, tournamentId, categoryId, request.levelIds);
    candidates.push(...loaded.states);
    for (const [key, type] of loaded.stageTypes) stageTypes.set(key, type);
  }
  // Only matches that still have to be played get a planned time; BYEs and final matches are left alone.
  const open = candidates.filter((ms) => (ms.status === 'scheduled' || ms.status === 'ready') && !ms.bye);
  // Locked slots (unless respectLockedTimes is false) and published ones (unless includePublished) keep their time and
  // status: the scheduler plans around them.
  const isFixed = (ms: MatchStateRecord): boolean =>
    typeof ms.plannedStartAt === 'string' &&
    ((ms.lockedTime === true && request.respectLockedTimes !== false) || (ms.scheduleStatus === 'published' && request.includePublished !== true));
  const byApiId = new Map(open.map((ms) => [ms.apiMatchId, ms]));
  // Every other planned match of the tournament (other categories and levels, drafts included) holds its court and its
  // players for its time, so two runs never double-book a court.
  const [allStates, registrations] = await Promise.all([listMatchStates(ctx, tournamentId, {}), ctx.deps.repos.registrations.list(tournamentId)]);
  const obstacles = allStates.filter((ms) => !byApiId.has(ms.apiMatchId) && typeof ms.plannedStartAt === 'string' && !ms.bye && !isFinal(ms.status));
  const people = new Map(registrations.map((r) => [r.id, playersOf(r)]));
  const playerIds = (ms: MatchStateRecord): string[] => [ms.participant1Id, ms.participant2Id].flatMap((r) => (r ? (people.get(r) ?? [r]) : []));

  const settings = tournament.settings as Record<string, unknown> | undefined;
  const matchDurationMinutes = request.matchDurationMinutes ?? numberSetting(settings, 'matchDurationMinutes', DEFAULT_DURATION_MINUTES);
  const minRestTimeMinutes = request.minRestTimeMinutes ?? numberSetting(settings, 'minRestTimeMinutes', DEFAULT_REST_MINUTES);
  const feeders = computeFeeders(
    candidates.map((ms) => ({
      id: ms.apiMatchId,
      scope: ms.scope,
      stageId: ms.stageId,
      stageType: feederStageType(stageTypes.get(stageKey(ms.scope, ms.stageId))),
      bracket: ms.bracket,
      round: ms.round,
      matchNumber: ms.matchNumber,
    })),
  );
  const knownEndTimes = new Map<string, Date>();
  for (const ms of candidates) {
    if (byApiId.has(ms.apiMatchId)) continue;
    const end = knownEnd(ms, ctx.now, matchDurationMinutes);
    if (end) knownEndTimes.set(ms.apiMatchId, end);
  }
  const fixedAt = (ms: MatchStateRecord): Pick<SchedulableMatch, 'lockedTime' | 'plannedStartAt' | 'plannedEndAt'> => ({
    lockedTime: true,
    plannedStartAt: new Date(ms.plannedStartAt as string),
    ...(ms.plannedEndAt ? { plannedEndAt: new Date(ms.plannedEndAt) } : {}),
  });
  const schedulable: SchedulableMatch[] = open.map((ms) => ({
    id: ms.apiMatchId,
    round: ms.round,
    matchNumber: ms.matchNumber,
    ...(ms.groupId !== null && ms.groupId !== undefined ? { groupId: `${ms.scope}#${ms.groupId}` } : {}),
    ...(ms.participant1Id ? { participant1Id: ms.participant1Id } : {}),
    ...(ms.participant2Id ? { participant2Id: ms.participant2Id } : {}),
    playerIds: playerIds(ms),
    ...(feeders.has(ms.apiMatchId) ? { feederIds: feeders.get(ms.apiMatchId) } : {}),
    ...(isFixed(ms) ? fixedAt(ms) : {}),
  }));
  for (const ms of obstacles) schedulable.push({ id: ms.apiMatchId, round: ms.round, matchNumber: ms.matchNumber, playerIds: playerIds(ms), ...fixedAt(ms) });
  const plan = scheduleTimes(computeEpochs(schedulable), {
    startTime: start,
    ...(end ? { endTime: end } : {}),
    matchDurationMinutes,
    bufferMinutes: request.bufferMinutes ?? numberSetting(settings, 'bufferMinutes', DEFAULT_BUFFER_MINUTES),
    concurrency: usable.length,
    minRestTimeMinutes,
    knownEndTimes,
  });

  // The new version is above every version already written on these matches, so draft rows are distinguishable.
  const scheduleVersion = open.reduce((max, ms) => Math.max(max, ms.scheduleVersion ?? 0), 0) + 1;
  const result: ScheduleResult = {
    scheduleVersion,
    scheduledCount: plan.planned.length,
    unscheduled: plan.unscheduled.map((u) => ({ matchId: u.matchId, reason: u.reason ?? 'unscheduled' })),
    waitedForFeeders: plan.stats.waitedForFeeders,
    minRestTimeMinutes,
  };
  const response = json(200, result);

  // Each MatchState is updated under its version so a concurrent command is never overwritten. Chunks are committed
  // in order; the audit and the idempotency record go with the last one, so a replay only follows a full run.
  const updates = plan.planned.map((p) => ({ planned: p, ms: byApiId.get(p.matchId) as MatchStateRecord }));
  const chunks: (typeof updates)[] = [];
  for (let i = 0; i < updates.length; i += CHUNK) chunks.push(updates.slice(i, i + CHUNK));
  if (chunks.length === 0) chunks.push([]);
  for (const [index, chunk] of chunks.entries()) {
    const tx = transaction(ctx.deps.table);
    for (const { planned, ms } of chunk) {
      tx.update(
        bracketKeys.matchState(tournamentId, ms.scope, ms.bracketMatchId),
        'SET plannedStartAt = :start, plannedEndAt = :end, scheduleVersion = :sv, scheduleStatus = :draft, updatedAt = :now ADD ver :one',
        andNotBulkLeased(
          {
            condition: 'ver = :ver',
            values: { ':start': planned.plannedStartAt.toISOString(), ':end': planned.plannedEndAt.toISOString(), ':sv': scheduleVersion, ':draft': 'draft', ':now': now, ':one': 1, ':ver': ms.ver },
          },
          now,
        ),
        () => errors.conflict('MATCH_CHANGED', 'A match changed while the schedule was generated; retry.'),
      );
    }
    if (index === chunks.length - 1) {
      tx.put(
        commandAudit(ctx, tournamentId, {
          action: 'schedule.generated',
          entityType: 'tournament',
          entityId: tournamentId,
          description: `Draft schedule v${scheduleVersion}: ${result.scheduledCount} planned, ${result.unscheduled.length} unscheduled.`,
          metadata: { categoryIds: request.categoryIds, courtIds: request.courtIds, scheduleVersion },
        }),
      );
      withIdempotency(ctx, response)(tx);
    }
    await commitMatchWrites(ctx, tx, chunk.map((u) => u.ms));
  }
  return response;
};
