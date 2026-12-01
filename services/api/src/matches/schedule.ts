// The schedule after generation (ADR-001 E6): read it, publish a draft version, clear it, and edit one match's slot.
// Planned times live on the MatchState items (ARCH-05); every write is conditioned on the MatchState version that
// was read and on no live bulk-lease fence (DDB 4.2), and multi-match writes go in ordered chunks with the audit and
// idempotency record in the last chunk, so a replay only follows a complete run.
import type { Schema } from '@courtmastr/api-types';
import type { RequestContext } from '../context';
import { keys } from '../data/keys';
import { transaction } from '../data/transaction';
import { json, withIdempotency } from '../handler-support';
import { ApiError, errors } from '../http/problem';
import type { ApiResponse } from '../http/types';
import { assertVersion, etag } from '../middleware/conditional';
import { commitMatchWrites, putMatchState } from './courts';
import { listMatchStates } from './match-list';
import { isFinal, matchToApi, type MatchStateRecord } from './match-state';
import { actorOf, commandAudit, isOrganizerLevel, loadCategory, loadMatchState, loadTournament } from './support';
import { offsetPage } from '../views/workspace';
import { playersOf } from '../workspace/registrations';
import { venueOf } from '../workspace/venues';

/** Leave room in each transaction for the audit and idempotency items. */
const CHUNK = 95;
const DEFAULT_DURATION_MINUTES = 30;

const byPlannedStart = (a: MatchStateRecord, b: MatchStateRecord): number =>
  (a.plannedStartAt ?? '').localeCompare(b.plannedStartAt ?? '') || (a.plannedCourtId ?? '').localeCompare(b.plannedCourtId ?? '') || a.apiMatchId.localeCompare(b.apiMatchId);

const isPlanned = (ms: MatchStateRecord): boolean => typeof ms.plannedStartAt === 'string' && ms.plannedStartAt.length > 0;

/** Removes the planned-slot fields (unschedule, clear). */
const withoutPlan = (ms: MatchStateRecord, now: string): MatchStateRecord => {
  const { plannedStartAt: _s, plannedEndAt: _e, plannedCourtId: _c, scheduleVersion: _v, scheduleStatus: _st, publishedAt: _p, publishedBy: _pb, lockedTime: _l, publishedStartAt: _ps, publishedEndAt: _pe, publishedCourtId: _pc, ...rest } = ms;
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
  await loadTournament(ctx, tournamentId);
  const planned = (await listMatchStates(ctx, tournamentId, {}))
    .filter((ms) => isPlanned(ms) && ms.scheduleStatus === 'published')
    .sort(byPlannedStart);
  const courts = new Map((await ctx.deps.repos.courts.list(await venueOf(ctx, tournamentId))).map((c) => [c.id, c]));
  const minute = 60_000;
  const blocks: Schema<'CourtBlock'>[] = [];
  const open = new Map<string, { courtId: string; first: string; start: number; end: number; count: number }>();
  const close = (b: { courtId: string; first: string; start: number; end: number; count: number }): void => {
    const refs = courts.get(b.courtId)?.externalRefs;
    blocks.push({
      blockKey: `${b.courtId}@${b.first}`,
      courtId: b.courtId,
      ...(refs && refs.length > 0 ? { courtExternalRefs: refs.map((r) => ({ system: r.system, externalId: r.externalId })) } : {}),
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

const DEFAULT_REST_MINUTES = 15;
export const restMinutes = (settings: Record<string, unknown> | undefined): number => {
  const value = settings?.minRestTimeMinutes;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : DEFAULT_REST_MINUTES;
};

interface MoveConflict {
  matchId: string;
  reason: 'PLAYER_OVERLAP' | 'REST_TIME' | 'COURT_CAPACITY';
  detail: string;
  /** The person in both matches (PLAYER_OVERLAP, REST_TIME). */
  playerId?: string;
}

/**
 * Why `next` cannot take its planned slot: a person (registrations resolved to players) in another planned match at
 * the same time or inside the rest time, or more matches at once than the tournament's usable courts.
 */
const moveConflicts = async (ctx: RequestContext, tournamentId: string, next: MatchStateRecord, settings: Record<string, unknown> | undefined): Promise<MoveConflict[]> => {
  const durationMs = durationMinutes(settings) * 60_000;
  const restMs = restMinutes(settings) * 60_000;
  const span = (ms: MatchStateRecord): { start: number; end: number } => {
    const start = Date.parse(ms.plannedStartAt as string);
    return { start, end: ms.plannedEndAt ? Date.parse(ms.plannedEndAt) : start + durationMs };
  };
  const [states, registrations, courts] = await Promise.all([
    listMatchStates(ctx, tournamentId, {}),
    ctx.deps.repos.registrations.list(tournamentId),
    venueOf(ctx, tournamentId).then((v) => ctx.deps.repos.courts.list(v)),
  ]);
  const people = new Map(registrations.map((r) => [r.id, playersOf(r)]));
  const peopleOf = (ms: MatchStateRecord): string[] => [ms.participant1Id, ms.participant2Id].flatMap((r) => (r ? (people.get(r) ?? [r]) : []));
  const mine = span(next);
  const myPeople = new Set(peopleOf(next));
  const others = states.filter((ms) => ms.apiMatchId !== next.apiMatchId && isPlanned(ms) && !isFinal(ms.status) && !ms.bye);
  const conflicts: MoveConflict[] = [];
  const overlapping: MatchStateRecord[] = [];
  for (const other of others) {
    const theirs = span(other);
    const overlaps = theirs.start < mine.end && mine.start < theirs.end;
    if (overlaps) overlapping.push(other);
    const shared = peopleOf(other).find((p) => myPeople.has(p));
    if (!shared) continue;
    if (overlaps) conflicts.push({ matchId: other.apiMatchId, reason: 'PLAYER_OVERLAP', playerId: shared, detail: `Player ${shared} is in match ${other.apiMatchId} at the same time.` });
    else if (theirs.start < mine.end + restMs && mine.start < theirs.end + restMs) {
      conflicts.push({ matchId: other.apiMatchId, reason: 'REST_TIME', playerId: shared, detail: `Player ${shared} would rest less than ${restMs / 60_000} min around match ${other.apiMatchId}.` });
    }
  }
  // Peak concurrency inside the slot: it can only rise at this match's start or another one's (an end equal to a start
  // does not overlap). A tournament without courts is not checked.
  const usable = courts.filter((c) => c.status !== 'maintenance').length;
  const spans = overlapping.map(span);
  const peak = Math.max(
    0,
    ...[mine.start, ...spans.map((o) => o.start).filter((t) => t > mine.start)].map((t) => 1 + spans.filter((o) => o.start <= t && t < o.end).length),
  );
  if (courts.length > 0 && peak > usable) {
    conflicts.push({ matchId: overlapping[0]?.apiMatchId ?? next.apiMatchId, reason: 'COURT_CAPACITY', detail: `${peak} matches would be planned at once on ${usable} usable courts.` });
  }
  return conflicts;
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
  const courtVenue = request.plannedCourtId ? await venueOf(ctx, tournamentId) : null;
  if (request.plannedCourtId && courtVenue) {
    const court = await ctx.deps.repos.courts.get(courtVenue, request.plannedCourtId);
    if (!court) throw errors.unprocessable('UNKNOWN_COURT', 'The planned court does not exist.');
  }
  const tournament = await loadTournament(ctx, tournamentId);
  let next: MatchStateRecord = { ...ms, updatedAt: now };
  if (request.plannedStartAt !== undefined) {
    if (request.plannedStartAt === null) {
      const { plannedStartAt: _s, plannedEndAt: _e, ...rest } = next;
      next = rest;
    } else {
      // The match keeps its own planned length; an unplanned one takes the tournament's match duration.
      const start = Date.parse(request.plannedStartAt);
      const length = isPlanned(ms) && ms.plannedEndAt ? Date.parse(ms.plannedEndAt) - Date.parse(ms.plannedStartAt as string) : durationMinutes(tournament.settings as Record<string, unknown> | undefined) * 60_000;
      next = { ...next, plannedStartAt: new Date(start).toISOString(), plannedEndAt: new Date(start + length).toISOString() };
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
  let overridden: MoveConflict[] = [];
  if (isPlanned(next) && next.plannedStartAt !== ms.plannedStartAt) {
    const found = await moveConflicts(ctx, tournamentId, next, tournament.settings as Record<string, unknown> | undefined);
    // force overrides rest and capacity, never a player in two matches at once.
    const forced = request.force === true && found.length > 0 && !found.some((c) => c.reason === 'PLAYER_OVERLAP');
    if (forced && !isOrganizerLevel(ctx)) throw errors.forbidden('FORCE_NOT_ALLOWED', 'Only organizers can override schedule conflicts.');
    const conflicts = forced ? [] : found;
    if (forced) overridden = found;
    if (conflicts.length > 0) {
      throw new ApiError(409, 'SCHEDULE_CONFLICT', {
        detail: conflicts.map((c) => c.detail).join(' '),
        errors: conflicts.map((c) => ({ pointer: '/plannedStartAt', code: c.reason, detail: c.detail })),
        extensions: { conflicts },
      });
    }
  }
  if (slotChanged) {
    const { publishedAt: _p, publishedBy: _pb, ...rest } = next;
    next = isPlanned(next) ? { ...rest, scheduleStatus: 'draft', scheduleVersion: ms.scheduleVersion ?? 1 } : rest;
    if (!isPlanned(next)) {
      const { scheduleStatus: _st, scheduleVersion: _v, publishedStartAt: _ps, publishedEndAt: _pe, publishedCourtId: _pc, ...unplanned } = next;
      next = unplanned;
    }
  }
  const tx = transaction(ctx.deps.table);
  const written = putMatchState(tx, ms, next, ctx);
  // Counted on the venue use item, which a venue switch deletes conditioned on the count it read: a plan on this
  // venue's court and a switch away from it cannot both commit.
  if (courtVenue) {
    tx.update(keys.venueUse(courtVenue, tournamentId), 'ADD plans :one', { condition: 'attribute_exists(PK)', values: { ':one': 1 } }, () =>
      errors.conflict('VENUE_CHANGED', 'The tournament changed venue while planning. Reload and try again.'),
    );
  }
  const response = json(200, matchToApi(written), { etag: etag(written.ver) });
  tx.put(
    commandAudit(ctx, tournamentId, {
      action: 'match.rescheduled',
      entityType: 'match',
      entityId: matchId,
      description: `Match ${ms.round}.${ms.matchNumber} rescheduled${written.plannedStartAt ? ` to ${written.plannedStartAt}` : ''}.`,
      metadata: {
        plannedStartAt: written.plannedStartAt ?? null,
        plannedCourtId: written.plannedCourtId ?? null,
        lockedTime: written.lockedTime === true,
        ...(overridden.length > 0 ? { overriddenConflicts: [...new Set(overridden.map((c) => c.reason))] } : {}),
      },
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
