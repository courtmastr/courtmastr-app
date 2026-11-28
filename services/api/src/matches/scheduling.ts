// Draft schedule generation (ARCH-05): the time-first scheduler of packages/domain runs here, server-side, and writes
// draft planned times onto MatchState items only. Publishing is a separate command (not part of E6).
import type { Schema } from '@courtmastr/api-types';
import { computeEpochs, scheduleTimes, type SchedulableMatch } from '@courtmastr/domain';
import type { RequestContext } from '../context';
import { bracketKeys, scopeOf } from '../data/bracket/scope';
import { id, keys } from '../data/keys';
import { transaction } from '../data/transaction';
import { json, withIdempotency } from '../handler-support';
import { errors } from '../http/problem';
import type { ApiResponse } from '../http/types';
import { commitMatchWrites } from './courts';
import { andNotBulkLeased, fromMatchStateItem, type MatchStateRecord } from './match-state';
import { commandAudit, loadCategory, loadTournament } from './support';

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

const loadCandidates = async (ctx: RequestContext, tournamentId: string, categoryId: string, levelIds: readonly string[] | undefined): Promise<MatchStateRecord[]> => {
  // Without levelIds every scope of the category (its own and each level's) is a candidate.
  const prefixes = levelIds && levelIds.length > 0 ? levelIds.map((l) => bracketKeys.scopePrefix(scopeOf(categoryId, l))) : [`S#${id(categoryId)}#`];
  const out: MatchStateRecord[] = [];
  for (const prefix of prefixes) {
    const items = await ctx.deps.table.queryAll({
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
      ExpressionAttributeValues: { ':pk': keys.bracketPartition(tournamentId), ':prefix': prefix },
      ConsistentRead: true,
    });
    for (const item of items) if (item.type === 'MatchState') out.push(fromMatchStateItem(item));
  }
  return out;
};

export const generateSchedule = async (ctx: RequestContext, tournamentId: string, request: ScheduleRequest): Promise<ApiResponse> => {
  const now = ctx.now.toISOString();
  const tournament = await loadTournament(ctx, tournamentId);
  const start = new Date(request.startTime);
  const end = request.endTime ? new Date(request.endTime) : undefined;
  if (end && end.getTime() <= start.getTime()) throw errors.unprocessable('INVALID_TIME_WINDOW', 'endTime must be after startTime.');

  const courts = await ctx.deps.repos.courts.list(tournamentId);
  const byId = new Map(courts.map((c) => [c.id, c]));
  const unknown = request.courtIds.filter((id) => !byId.has(id));
  if (unknown.length > 0) throw errors.unprocessable('UNKNOWN_COURT', `Unknown courts: ${unknown.join(', ')}.`);
  const usable = request.courtIds.filter((id) => byId.get(id)?.status !== 'maintenance');
  if (usable.length === 0) throw errors.unprocessable('NO_USABLE_COURTS', 'Every selected court is in maintenance.');

  const candidates: MatchStateRecord[] = [];
  for (const categoryId of request.categoryIds) {
    await loadCategory(ctx, tournamentId, categoryId);
    candidates.push(...(await loadCandidates(ctx, tournamentId, categoryId, request.levelIds)));
  }
  // Only matches that still have to be played get a planned time; BYEs and final matches are left alone.
  const open = candidates.filter((ms) => (ms.status === 'scheduled' || ms.status === 'ready') && !ms.bye);
  const byApiId = new Map(open.map((ms) => [ms.apiMatchId, ms]));

  const settings = tournament.settings as Record<string, unknown> | undefined;
  const schedulable: SchedulableMatch[] = open.map((ms) => ({
    id: ms.apiMatchId,
    round: ms.round,
    matchNumber: ms.matchNumber,
    ...(ms.groupId !== null && ms.groupId !== undefined ? { groupId: `${ms.scope}#${ms.groupId}` } : {}),
    ...(ms.participant1Id ? { participant1Id: ms.participant1Id } : {}),
    ...(ms.participant2Id ? { participant2Id: ms.participant2Id } : {}),
  }));
  const plan = scheduleTimes(computeEpochs(schedulable), {
    startTime: start,
    ...(end ? { endTime: end } : {}),
    matchDurationMinutes: request.matchDurationMinutes ?? numberSetting(settings, 'matchDurationMinutes', DEFAULT_DURATION_MINUTES),
    bufferMinutes: request.bufferMinutes ?? numberSetting(settings, 'bufferMinutes', DEFAULT_BUFFER_MINUTES),
    concurrency: usable.length,
    minRestTimeMinutes: request.minRestTimeMinutes ?? numberSetting(settings, 'minRestTimeMinutes', DEFAULT_REST_MINUTES),
  });

  // The new version is above every version already written on these matches, so draft rows are distinguishable.
  const scheduleVersion = open.reduce((max, ms) => Math.max(max, ms.scheduleVersion ?? 0), 0) + 1;
  const result: ScheduleResult = {
    scheduleVersion,
    scheduledCount: plan.planned.length,
    unscheduled: plan.unscheduled.map((u) => ({ matchId: u.matchId, reason: u.reason ?? 'unscheduled' })),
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
