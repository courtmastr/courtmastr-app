// The schedule after generation (ADR-001 E6): read it, publish a draft version, clear it, and edit one match's slot.
// Planned times live on the MatchState items (ARCH-05); every write is conditioned on the MatchState version that
// was read and on no live bulk-lease fence (DDB 4.2), and multi-match writes go in ordered chunks with the audit and
// idempotency record in the last chunk, so a replay only follows a complete run.
import type { Schema } from '@courtmastr/api-types';
import type { RequestContext } from '../context';
import { transaction } from '../data/transaction';
import { json, withIdempotency } from '../handler-support';
import { errors } from '../http/problem';
import type { ApiResponse } from '../http/types';
import { assertVersion, etag } from '../middleware/conditional';
import { commitMatchWrites, putMatchState } from './courts';
import { listMatchStates } from './match-list';
import { isFinal, matchToApi, type MatchStateRecord } from './match-state';
import { actorOf, commandAudit, loadCategory, loadMatchState, loadTournament } from './support';
import { offsetPage } from '../views/workspace';
import { listCatalogCourts, type CatalogCourtRecord } from '../workspace/catalog-courts';

/** Leave room in each transaction for the audit and idempotency items. */
const CHUNK = 95;
const DEFAULT_DURATION_MINUTES = 30;

const byPlannedStart = (a: MatchStateRecord, b: MatchStateRecord): number =>
  (a.plannedStartAt ?? '').localeCompare(b.plannedStartAt ?? '') || (a.plannedCourtId ?? '').localeCompare(b.plannedCourtId ?? '') || a.apiMatchId.localeCompare(b.apiMatchId);

const isPlanned = (ms: MatchStateRecord): boolean => typeof ms.plannedStartAt === 'string' && ms.plannedStartAt.length > 0;

/** Removes the planned-slot fields (unschedule, clear). */
const withoutPlan = (ms: MatchStateRecord, now: string): MatchStateRecord => {
  const { plannedStartAt: _s, plannedEndAt: _e, plannedCourtId: _c, scheduleVersion: _v, scheduleStatus: _st, publishedAt: _p, publishedBy: _pb, lockedTime: _l, ...rest } = ms;
  return { ...rest, updatedAt: now };
};

/** Writes `changes` in ordered, version-conditioned chunks; `finish` adds the audit and idempotency items to the last. */
const writeChunks = async (ctx: RequestContext, changes: readonly { previous: MatchStateRecord; next: MatchStateRecord }[], finish: (tx: ReturnType<typeof transaction>) => void): Promise<void> => {
  const chunks: (typeof changes)[] = [];
  for (let i = 0; i < changes.length; i += CHUNK) chunks.push(changes.slice(i, i + CHUNK));
  if (chunks.length === 0) chunks.push([]);
  for (const [index, chunk] of chunks.entries()) {
    const tx = transaction(ctx.deps.table);
    for (const { previous, next } of chunk) putMatchState(tx, previous, next, ctx);
    if (index === chunks.length - 1) finish(tx);
    await commitMatchWrites(ctx, tx, chunk.map((c) => c.previous));
  }
};

// ------------------------------------------------------------------ GET /schedule

export const getSchedule = async (
  ctx: RequestContext,
  tournamentId: string,
  query: { categoryId?: string; scheduleStatus?: 'draft' | 'published'; cursor?: string; limit: number },
): Promise<ApiResponse> => {
  await loadTournament(ctx, tournamentId);
  if (query.categoryId) await loadCategory(ctx, tournamentId, query.categoryId);
  const planned = (await listMatchStates(ctx, tournamentId, query.categoryId ? { categoryId: query.categoryId } : {}))
    .filter(isPlanned)
    .filter((ms) => !query.scheduleStatus || ms.scheduleStatus === query.scheduleStatus)
    .sort(byPlannedStart);
  const page = offsetPage(planned, query.cursor, query.limit);
  const versions = planned.map((ms) => ms.scheduleVersion ?? 0).filter((v) => v > 0);
  const body: Schema<'SchedulePage'> = {
    items: page.items.map((ms) => matchToApi(ms)),
    nextCursor: page.nextCursor,
    scheduleVersion: versions.length > 0 ? Math.max(...versions) : null,
  };
  return json(200, body);
};

// ------------------------------------------------------------------ GET /court-blocks (ARCH-10)

/** Planned matches without an end are held for this long. */
const DEFAULT_MATCH_MINUTES = 30;

/**
 * Coarse court blocks from the published schedule: per court, matches less than `mergeGapMinutes` apart form one
 * block, padded on both ends. A match without a planned court (the generator plans times; courts are assigned on the
 * day) holds every court of the tournament. What a facility calendar holds, not per-match reservations.
 */
export const listCourtBlocks = async (ctx: RequestContext, tournamentId: string, options: { padMinutes: number; mergeGapMinutes: number }): Promise<ApiResponse> => {
  const tournament = await loadTournament(ctx, tournamentId);
  const planned = (await listMatchStates(ctx, tournamentId, {}))
    .filter((ms) => isPlanned(ms) && ms.scheduleStatus === 'published')
    .sort(byPlannedStart);
  const courts = new Map((await ctx.deps.repos.courts.list(tournamentId)).map((c) => [c.id, c]));
  // A court without its own external IDs carries those of the catalogue court it references (#230), so a facility
  // maps its resource IDs once on the catalogue.
  const catalogue = tournament.orgId && [...courts.values()].some((c) => c.catalogCourtId) ? new Map((await listCatalogCourts(ctx, tournament.orgId)).map((c) => [c.id, c])) : new Map<string, CatalogCourtRecord>();
  const minute = 60_000;
  const blocks: Schema<'CourtBlock'>[] = [];
  const open = new Map<string, { courtId: string; first: string; start: number; end: number; count: number }>();
  const close = (b: { courtId: string; first: string; start: number; end: number; count: number }): void => {
    const court = courts.get(b.courtId);
    const own = court?.externalRefs;
    const refs = own && own.length > 0 ? own : court?.catalogCourtId ? catalogue.get(court.catalogCourtId)?.externalRefs : undefined;
    blocks.push({
      blockKey: `${b.courtId}@${b.first}`,
      courtId: b.courtId,
      ...(refs && refs.length > 0 ? { courtExternalRefs: refs.map((r) => ({ system: r.system, externalId: r.externalId })) } : {}),
      ...(court?.catalogCourtId ? { catalogCourtId: court.catalogCourtId } : {}),
      startAt: new Date(b.start - options.padMinutes * minute).toISOString(),
      endAt: new Date(b.end + options.padMinutes * minute).toISOString(),
      matchCount: b.count,
    });
  };
  for (const ms of planned) {
    const start = Date.parse(ms.plannedStartAt as string);
    const end = typeof ms.plannedEndAt === 'string' ? Date.parse(ms.plannedEndAt) : start + DEFAULT_MATCH_MINUTES * minute;
    const courtIds = ms.plannedCourtId ? [ms.plannedCourtId] : [...courts.keys()];
    for (const courtId of courtIds) {
      const current = open.get(courtId);
      if (current && start - current.end <= options.mergeGapMinutes * minute) {
        current.end = Math.max(current.end, end);
        current.count += 1;
        continue;
      }
      if (current) close(current);
      open.set(courtId, { courtId, first: ms.plannedStartAt as string, start, end, count: 1 });
    }
  }
  for (const b of open.values()) close(b);
  blocks.sort((a, b) => a.startAt.localeCompare(b.startAt) || a.courtId.localeCompare(b.courtId));
  const versions = planned.map((ms) => ms.scheduleVersion ?? 0).filter((v) => v > 0);
  const body: Schema<'CourtBlockList'> = { items: blocks, scheduleVersion: versions.length > 0 ? Math.max(...versions) : null };
  return json(200, body);
};

// ------------------------------------------------------------------ POST /schedule/publish

/**
 * Publishes the draft rows of `scheduleVersion` (in the given categories, or all). The version must be the newest
 * draft version in scope: publishing an older draft than the one on screen elsewhere is a 409, never a silent mix.
 */
export const publishSchedule = async (ctx: RequestContext, tournamentId: string, request: Schema<'SchedulePublishRequest'>): Promise<ApiResponse> => {
  const now = ctx.now.toISOString();
  await loadTournament(ctx, tournamentId);
  const categoryIds = request.categoryIds && request.categoryIds.length > 0 ? new Set(request.categoryIds) : null;
  if (categoryIds) for (const c of categoryIds) await loadCategory(ctx, tournamentId, c);
  const drafts = (await listMatchStates(ctx, tournamentId, {})).filter(
    (ms) => isPlanned(ms) && ms.scheduleStatus === 'draft' && (!categoryIds || categoryIds.has(ms.categoryId ?? '')),
  );
  if (drafts.length === 0) throw errors.conflict('NO_DRAFT_SCHEDULE', 'There is no draft schedule to publish.');
  const current = drafts.reduce((max, ms) => Math.max(max, ms.scheduleVersion ?? 0), 0);
  if (request.scheduleVersion !== current) {
    throw errors.conflict('SCHEDULE_VERSION_MISMATCH', `The newest draft is version ${current}, not ${request.scheduleVersion}; reload the schedule.`);
  }
  const publishedBy = actorOf(ctx).actorId;
  const changes = drafts
    .filter((ms) => ms.scheduleVersion === current)
    .map((previous) => ({ previous, next: { ...previous, scheduleStatus: 'published' as const, publishedAt: now, publishedBy, updatedAt: now } }));
  const result: Schema<'SchedulePublishResult'> = { publishedCount: changes.length, publishedAt: now, scheduleVersion: current };
  const response = json(200, result);
  await writeChunks(ctx, changes, (tx) => {
    tx.put(
      commandAudit(ctx, tournamentId, {
        action: 'schedule.published',
        entityType: 'tournament',
        entityId: tournamentId,
        description: `Schedule v${current} published (${changes.length} matches).`,
        metadata: { scheduleVersion: current, categoryIds: categoryIds ? [...categoryIds] : null },
      }),
    );
    withIdempotency(ctx, response)(tx);
  });
  return response;
};

// ------------------------------------------------------------------ DELETE /schedule

/** Clears planned slots of open matches (drafts only unless includePublished). Final and in-progress matches keep theirs. */
export const clearSchedule = async (ctx: RequestContext, tournamentId: string, options: { categoryId?: string; includePublished: boolean }): Promise<ApiResponse> => {
  const now = ctx.now.toISOString();
  await loadTournament(ctx, tournamentId);
  if (options.categoryId) await loadCategory(ctx, tournamentId, options.categoryId);
  const targets = (await listMatchStates(ctx, tournamentId, options.categoryId ? { categoryId: options.categoryId } : {})).filter(
    (ms) => isPlanned(ms) && !isFinal(ms.status) && ms.status !== 'in_progress' && (options.includePublished || ms.scheduleStatus !== 'published'),
  );
  const response: ApiResponse = { status: 204 };
  await writeChunks(
    ctx,
    targets.map((previous) => ({ previous, next: withoutPlan(previous, now) })),
    (tx) => {
      tx.put(
        commandAudit(ctx, tournamentId, {
          action: 'schedule.cleared',
          entityType: 'tournament',
          entityId: tournamentId,
          description: `Schedule cleared (${targets.length} matches${options.includePublished ? ', published included' : ''}).`,
          metadata: { categoryId: options.categoryId ?? null, includePublished: options.includePublished },
        }),
      );
      withIdempotency(ctx, response)(tx);
    },
  );
  return response;
};

// ------------------------------------------------------------------ PATCH / DELETE /matches/{m}/schedule

const durationMinutes = (settings: Record<string, unknown> | undefined): number => {
  const value = settings?.matchDurationMinutes;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : DEFAULT_DURATION_MINUTES;
};

/**
 * Moves one match's slot (start time, planned court, time lock). A changed slot of a published match goes back to
 * draft, so the public schedule only changes on the next publish.
 */
export const updateMatchSchedule = async (ctx: RequestContext, tournamentId: string, matchId: string, request: Schema<'MatchScheduleUpdate'>): Promise<ApiResponse> => {
  const now = ctx.now.toISOString();
  const ms = await loadMatchState(ctx.deps.table, tournamentId, matchId, now);
  assertVersion(ctx.ifMatch, ms.ver, { current: ms.ver });
  if (isFinal(ms.status)) throw errors.conflict('MATCH_FINAL', 'A final match cannot be rescheduled.');
  if (ms.status === 'in_progress') throw errors.conflict('MATCH_IN_PROGRESS', 'An in-progress match cannot be rescheduled.');
  if (request.plannedCourtId) {
    const court = await ctx.deps.repos.courts.get(tournamentId, request.plannedCourtId);
    if (!court) throw errors.unprocessable('UNKNOWN_COURT', 'The planned court does not exist.');
  }
  const tournament = await loadTournament(ctx, tournamentId);
  let next: MatchStateRecord = { ...ms, updatedAt: now };
  if (request.plannedStartAt !== undefined) {
    if (request.plannedStartAt === null) {
      const { plannedStartAt: _s, plannedEndAt: _e, ...rest } = next;
      next = rest;
    } else {
      const start = Date.parse(request.plannedStartAt);
      next = { ...next, plannedStartAt: new Date(start).toISOString(), plannedEndAt: new Date(start + durationMinutes(tournament.settings as Record<string, unknown> | undefined) * 60_000).toISOString() };
    }
  }
  if (request.plannedCourtId !== undefined) {
    if (request.plannedCourtId === null) {
      const { plannedCourtId: _c, ...rest } = next;
      next = rest;
    } else next = { ...next, plannedCourtId: request.plannedCourtId };
  }
  if (request.lockedTime !== undefined) next = { ...next, lockedTime: request.lockedTime };
  const slotChanged = next.plannedStartAt !== ms.plannedStartAt || next.plannedCourtId !== ms.plannedCourtId;
  if (slotChanged) {
    const { publishedAt: _p, publishedBy: _pb, ...rest } = next;
    next = isPlanned(next) ? { ...rest, scheduleStatus: 'draft', scheduleVersion: ms.scheduleVersion ?? 1 } : rest;
    if (!isPlanned(next)) {
      const { scheduleStatus: _st, scheduleVersion: _v, ...unplanned } = next;
      next = unplanned;
    }
  }
  const tx = transaction(ctx.deps.table);
  const written = putMatchState(tx, ms, next, ctx);
  const response = json(200, matchToApi(written), { etag: etag(written.ver) });
  tx.put(
    commandAudit(ctx, tournamentId, {
      action: 'match.rescheduled',
      entityType: 'match',
      entityId: matchId,
      description: `Match ${ms.round}.${ms.matchNumber} rescheduled${written.plannedStartAt ? ` to ${written.plannedStartAt}` : ''}.`,
      metadata: { plannedStartAt: written.plannedStartAt ?? null, plannedCourtId: written.plannedCourtId ?? null, lockedTime: written.lockedTime === true },
    }),
  );
  withIdempotency(ctx, response)(tx);
  await commitMatchWrites(ctx, tx, [ms]);
  return response;
};

export const unscheduleMatch = async (ctx: RequestContext, tournamentId: string, matchId: string): Promise<ApiResponse> => {
  const now = ctx.now.toISOString();
  const ms = await loadMatchState(ctx.deps.table, tournamentId, matchId, now);
  assertVersion(ctx.ifMatch, ms.ver, { current: ms.ver });
  if (isFinal(ms.status)) throw errors.conflict('MATCH_FINAL', 'A final match cannot be unscheduled.');
  if (ms.status === 'in_progress') throw errors.conflict('MATCH_IN_PROGRESS', 'An in-progress match cannot be unscheduled.');
  const tx = transaction(ctx.deps.table);
  const written = putMatchState(tx, ms, withoutPlan(ms, now), ctx);
  const response = json(200, matchToApi(written), { etag: etag(written.ver) });
  tx.put(commandAudit(ctx, tournamentId, { action: 'match.unscheduled', entityType: 'match', entityId: matchId, description: `Match ${ms.round}.${ms.matchNumber} unscheduled.` }));
  withIdempotency(ctx, response)(tx);
  await commitMatchWrites(ctx, tx, [ms]);
  return response;
};
