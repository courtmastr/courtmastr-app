// The waiting queue (ADR-001 E6): mark ready (onto the planned court), delay (back of the queue, court or call
// released) and queue order (reorder, reset). Calling players to a court is Call to Court (matches/court-calls.ts). Every write is
// conditioned on the MatchState version that was read and on no live bulk-lease fence (DDB 4.2, 5.2).
import type { Schema } from '@courtmastr/api-types';
import type { RequestContext } from '../context';
import { gsiKeys } from '../data/keys';
import type { TournamentRecord } from '../data/repositories';
import { transaction, type Transaction } from '../data/transaction';
import type { Item } from '../data/table';
import { json, withIdempotency } from '../handler-support';
import { errors } from '../http/problem';
import type { ApiResponse } from '../http/types';
import { assertVersion, etag } from '../middleware/conditional';
import { commitMatchWrites, planCourtAssignment, putMatchState } from './courts';
import { Floor, holdsFloor, withFloorRetry } from './floor';
import { listMatchStates } from './match-list';
import { fromMatchStateItem, isFinal, isQueued, matchToApi, refreshQueue, type MatchStateRecord } from './match-state';
import { activityItem, commandAudit, loadMatchState, loadTournament } from './support';

/** Leave room in each transaction for the audit and idempotency items. */
const CHUNK = 95;

const matchResponse = (ms: MatchStateRecord): ApiResponse => json(200, matchToApi(ms), { etag: etag(ms.ver) });

const assertOpen = (ms: MatchStateRecord): void => {
  if (isFinal(ms.status)) throw errors.conflict('MATCH_FINAL', 'The match is already final.');
  if (ms.status === 'in_progress') throw errors.conflict('MATCH_IN_PROGRESS', 'The match is in progress.');
};

// ------------------------------------------------------------------ POST /ready

/**
 * A match is `ready` when it is on its court waiting to start (court assignment drives on-court state). Marking a
 * scheduled match ready puts it on its planned court with the same claim and blockers as a court assignment; soft
 * blockers are not overridden here (use the court assignment with force).
 */
export const markMatchReady = async (ctx: RequestContext, tournamentId: string, matchId: string): Promise<ApiResponse> =>
  withFloorRetry(async () => {
    const ms = await loadMatchState(ctx.deps.table, tournamentId, matchId, ctx.now.toISOString());
    assertVersion(ctx.ifMatch, ms.ver, { current: ms.ver });
    assertOpen(ms);
    if (ms.status === 'ready') throw errors.conflict('ALREADY_READY', 'The match is already ready on a court.');
    if (!ms.plannedCourtId) throw errors.conflict('NO_PLANNED_COURT', 'The match has no planned court; assign a court instead.');
    const { written, court, tx } = await planCourtAssignment(ctx, tournamentId, matchId, ms.plannedCourtId);
    const response = matchResponse(written);
    tx.put(commandAudit(ctx, tournamentId, { action: 'match.ready', entityType: 'match', entityId: matchId, description: `Match ${ms.round}.${ms.matchNumber} ready on ${court.name}.`, metadata: { courtId: court.id } }));
    withIdempotency(ctx, response)(tx);
    await commitMatchWrites(ctx, tx, [ms]);
    return response;
  });

// ------------------------------------------------------------------ POST /delay

const queueItems = async (ctx: RequestContext, tournamentId: string): Promise<Item[]> =>
  ctx.deps.table.queryAll({
    IndexName: 'GSI2',
    KeyConditionExpression: 'GSI2PK = :pk',
    ExpressionAttributeValues: { ':pk': gsiKeys.queuePartition(tournamentId) },
  });

const shiftIso = (iso: string | undefined, minutes: number): string | undefined => (iso ? new Date(Date.parse(iso) + minutes * 60_000).toISOString() : undefined);

/**
 * Delays a match that has not started: it goes to the back of the queue (its court is released in the same
 * transaction) and a planned time moves by `minutes`.
 */
export const delayMatch = async (ctx: RequestContext, tournamentId: string, matchId: string, request: Schema<'MatchDelayRequest'>): Promise<ApiResponse> =>
  withFloorRetry(async () => {
    const now = ctx.now.toISOString();
    const ms = await loadMatchState(ctx.deps.table, tournamentId, matchId, now);
    assertVersion(ctx.ifMatch, ms.ver, { current: ms.ver });
    assertOpen(ms);
    const queued = (await queueItems(ctx, tournamentId)).map(fromMatchStateItem).filter((q) => q.apiMatchId !== matchId);
    const back = queued.reduce((max, q) => Math.max(max, q.queueOrder), 0) + 1;
    const tx = transaction(ctx.deps.table);
    // Its court or on-deck call and its people are freed through the one release function.
    const floor = holdsFloor(ms) ? await Floor.load(ctx, await loadTournament(ctx, tournamentId), { matches: [ms] }) : null;
    floor?.release(matchId, { promote: false });
    floor?.write(tx, new Set([matchId]));
    const base: MatchStateRecord = floor ? floor.recordOf(ms, now) : ms;
    const { courtId: _court, calledAt: _called, calledCourtId: _calledCourt, queuedAt: _queuedAt, ...rest } = base;
    const next: MatchStateRecord = refreshQueue(
      {
        ...rest,
        status: 'scheduled',
        queueOrder: back,
        delayedAt: now,
        delayMinutes: request.minutes,
        ...(request.reason ? { delayReason: request.reason } : {}),
        ...(ms.plannedStartAt ? { plannedStartAt: shiftIso(ms.plannedStartAt, request.minutes), plannedEndAt: shiftIso(ms.plannedEndAt, request.minutes) } : {}),
        updatedAt: now,
      },
      now,
    );
    const written = putMatchState(tx, ms, next, ctx);
    const response = matchResponse(written);
    const description = `Match ${ms.round}.${ms.matchNumber} delayed ${request.minutes} min${request.reason ? ` (${request.reason})` : ''}.`;
    tx.put(commandAudit(ctx, tournamentId, { action: 'match.delayed', entityType: 'match', entityId: matchId, description, metadata: { minutes: request.minutes, releasedCourtId: ms.courtId ?? null, undoneCallCourtId: ms.calledCourtId ?? null } }));
    tx.put(activityItem(ctx, tournamentId, 'match_delayed', description, matchId));
    withIdempotency(ctx, response)(tx);
    await commitMatchWrites(ctx, tx, [ms]);
    return response;
  });

// ------------------------------------------------------------------ PUT /queue, POST /queue/reset

const queuedStates = async (ctx: RequestContext, tournamentId: string): Promise<MatchStateRecord[]> =>
  (await listMatchStates(ctx, tournamentId, { queued: true })).filter(isQueued);

/**
 * Rewrites queueOrder for the matches whose position changes, in version-conditioned chunks committed in order
 * (each chunk is atomic; the audit and idempotency record go with the last, so a replay only follows a full run).
 */
const writeQueueOrder = async (ctx: RequestContext, tournamentId: string, ordered: readonly MatchStateRecord[], audit: { action: string; description: string }): Promise<ApiResponse> => {
  const now = ctx.now.toISOString();
  const changes = ordered.map((ms, index) => ({ ms, order: index + 1 })).filter(({ ms, order }) => ms.queueOrder !== order);
  const result = ordered.map((ms, index) => ({ ...ms, queueOrder: index + 1 }));
  const written = new Map<string, MatchStateRecord>();
  const chunks: (typeof changes)[] = [];
  for (let i = 0; i < changes.length; i += CHUNK) chunks.push(changes.slice(i, i + CHUNK));
  if (chunks.length === 0) chunks.push([]);
  let response: ApiResponse | null = null;
  for (const [index, chunk] of chunks.entries()) {
    const tx: Transaction = transaction(ctx.deps.table);
    for (const { ms, order } of chunk) written.set(ms.apiMatchId, putMatchState(tx, ms, { ...ms, queueOrder: order, updatedAt: now }, ctx));
    if (index === chunks.length - 1) {
      const items = result.map((ms) => matchToApi(written.get(ms.apiMatchId) ?? ms));
      const page: Schema<'MatchPage'> = { items, nextCursor: null };
      response = json(200, page);
      tx.put(commandAudit(ctx, tournamentId, { action: audit.action, entityType: 'tournament', entityId: tournamentId, description: audit.description, metadata: { changed: changes.length } }));
      withIdempotency(ctx, response)(tx);
    }
    await commitMatchWrites(ctx, tx, chunk.map((c) => c.ms));
  }
  return response as ApiResponse;
};

/** PUT /queue: the listed matches go first, in that order; the rest of the queue keeps its relative order after them. */
export const reorderQueue = async (ctx: RequestContext, tournamentId: string, request: Schema<'QueueOrderRequest'>): Promise<ApiResponse> => {
  await loadTournament(ctx, tournamentId);
  const queue = await queuedStates(ctx, tournamentId);
  const byId = new Map(queue.map((ms) => [ms.apiMatchId, ms]));
  const unknown = request.matchIds.filter((id) => !byId.has(id));
  if (unknown.length > 0) throw errors.unprocessable('NOT_QUEUED', `Not in the waiting queue: ${unknown.join(', ')}.`);
  const listed = new Set(request.matchIds);
  const ordered = [...request.matchIds.map((id) => byId.get(id) as MatchStateRecord), ...queue.filter((ms) => !listed.has(ms.apiMatchId))];
  return writeQueueOrder(ctx, tournamentId, ordered, { action: 'queue.reordered', description: `Queue reordered (${request.matchIds.length} matches placed first).` });
};

const fifo = (a: MatchStateRecord, b: MatchStateRecord): number =>
  (a.queuedAt ?? '').localeCompare(b.queuedAt ?? '') || a.queueOrder - b.queueOrder || a.apiMatchId.localeCompare(b.apiMatchId);
const byRound = (a: MatchStateRecord, b: MatchStateRecord): number => a.round - b.round || a.matchNumber - b.matchNumber || fifo(a, b);

/**
 * POST /queue/reset: FIFO (by queuedAt) or by round. With categoryId only that category's matches are re-sorted,
 * inside the queue positions they already hold; the other matches keep their positions.
 */
export const resetQueue = async (ctx: RequestContext, tournamentId: string, request: Schema<'QueueResetRequest'>): Promise<ApiResponse> => {
  const tournament: TournamentRecord = await loadTournament(ctx, tournamentId);
  if (request.categoryId && !(await ctx.deps.repos.categories.get(tournamentId, request.categoryId))) throw errors.notFound('CATEGORY_NOT_FOUND', 'Category not found.');
  const queue = await queuedStates(ctx, tournamentId);
  const inScope = (ms: MatchStateRecord): boolean => !request.categoryId || ms.categoryId === request.categoryId;
  const sorted = queue.filter(inScope).sort(request.mode === 'fifo' ? fifo : byRound);
  let next = 0;
  const ordered = queue.map((ms) => (inScope(ms) ? (sorted[next++] as MatchStateRecord) : ms));
  return writeQueueOrder(ctx, tournament.id, ordered, {
    action: 'queue.reset',
    description: `Queue reset (${request.mode === 'fifo' ? 'first in, first out' : 'by round'}${request.categoryId ? `, category ${request.categoryId}` : ''}).`,
  });
};

