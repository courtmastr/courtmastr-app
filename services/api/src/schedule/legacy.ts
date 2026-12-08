// The five deprecated schedule write routes (spec 03 PR 3b-3 part 2), kept for the web app until 3c. Partner keys use the venue-day routes (closed to partners 2026-12-08, RamC).
// Each one runs the venue-day ledger commands with a fresh read (no If-Match on the ledger) and retries a STALE_WRITE up
// to 3 times. Their request and response shapes stay; what changed is listed in the PR under breaking changes.
import type { Schema } from '@courtmastr/api-types';
import { applyLedgerChanges, type LedgerSlot, type VenueDayLedger } from '@courtmastr/domain';
import type { RequestContext } from '../context';
import { json } from '../handler-support';
import { ApiError, errors } from '../http/problem';
import type { ApiResponse } from '../http/types';
import { isFinal, matchToApi, type MatchStateRecord } from '../matches/match-state';
import { isOrganizerLevel, loadCategory, loadMatchState } from '../matches/support';
import { assertVersion, etag } from '../middleware/conditional';
import { personsOfRegistrations } from '../workspace/persons';
import { applied, locksDecision, placeDecision, publishDecision, removeDecision, runLedgerCommand, type CommandChange, type CommandInput, type Decide, type LedgerRun } from './commands';
import { generateChange, planVenueDay } from './generate';
import { competitionToken, loadVenueLedgers, minutesToIso, planFields, type StoredLedger } from './ledger-store';
import { dayClock, dayOfInstant, durationMinutes, tournamentVenue, type TournamentVenue } from './venue-day';

const FRESH = { fresh: true } as const;
const MINUTE = 60_000;

/** The ledger plans whole minutes; the old routes took any instant. */
const wholeMinute = (iso: string): number => Math.ceil(Date.parse(iso) / MINUTE) * MINUTE;

/** Every ledger day of the tournament's venue that holds one of its slots, in date order. */
const ownDays = async (ctx: RequestContext, venue: TournamentVenue): Promise<StoredLedger[]> => {
  const own = competitionToken(venue.tournament);
  return (await loadVenueLedgers(ctx.deps.table, venue.venueId)).filter((s) => Object.values(s.ledger.slots).some((slot) => slot.owner === own));
};

const withoutFlags = (ledger: VenueDayLedger, matchIds: readonly string[]): VenueDayLedger => ({
  ...ledger,
  slots: { ...ledger.slots, ...Object.fromEntries(matchIds.filter((id) => ledger.slots[id]).map((id) => [id, { ...ledger.slots[id], flags: '' }])) },
});

/** The old routes moved locked and published matches: the step sees those slots without flags (a moved one goes back to draft). */
const unflagged = (decide: Decide, matchIds: readonly string[]): Decide => (input) => decide({ ...input, read: { ...input.read, ledger: withoutFlags(input.read.ledger, matchIds) } });

/** Runs the steps in order on one ledger and saves them as one change, one version up. */
const chain = (steps: readonly Decide[], audit?: (changed: readonly string[]) => CommandChange['audit']): Decide =>
  async (input) => {
    let current: CommandInput = input;
    const done: CommandChange[] = [];
    for (const step of steps) {
      const change = await step(current);
      if (!change) continue;
      done.push(change);
      current = { ...current, read: { ...current.read, ledger: change.next, holders: change.holders ?? current.read.holders } };
    }
    if (done.length === 0) return null;
    const changed = [...new Set(done.flatMap((c) => c.changed))];
    return {
      next: { ...current.read.ledger, version: input.read.ledger.version + 1 },
      changed,
      audit: audit ? audit(changed) : done[0].audit,
      extra: (tx) => done.forEach((c) => c.extra?.(tx)),
    };
  };

/** The match as the ledger leaves it: plan copies are written after the commit, the response before. */
const matchView = (ms: MatchStateRecord, run: LedgerRun | null): ApiResponse => {
  const fields = run ? planFields(run.next.slots[ms.apiMatchId], run.day.dayStart) : planFields(undefined, new Date(0));
  const view: Record<string, unknown> = { ...ms };
  for (const [field, value] of Object.entries(fields)) {
    if (value === null) delete view[field];
    else view[field] = value;
  }
  return json(200, matchToApi(view as unknown as MatchStateRecord), { etag: etag(ms.ver) });
};

const ignored = async (): Promise<ApiResponse> => json(200, null);

const loadOpenMatch = async (ctx: RequestContext, tournamentId: string, matchId: string): Promise<MatchStateRecord> => {
  const ms = await loadMatchState(ctx.deps.table, tournamentId, matchId, ctx.now.toISOString());
  assertVersion(ctx.ifMatch, ms.ver, { current: ms.ver });
  if (isFinal(ms.status)) throw errors.conflict('MATCH_FINAL', 'A final match cannot be rescheduled.');
  if (ms.status === 'in_progress') throw errors.conflict('MATCH_IN_PROGRESS', 'An in-progress match cannot be rescheduled.');
  return ms;
};

const dayOfMatch = async (ctx: RequestContext, venue: TournamentVenue, matchId: string): Promise<StoredLedger | undefined> => {
  const own = competitionToken(venue.tournament);
  return (await ownDays(ctx, venue)).find((s) => s.ledger.slots[matchId]?.owner === own);
};

// ------------------------------------------------------------------ PATCH / DELETE /matches/{m}/schedule

const OLD_REASONS: Record<string, string> = { PLAYER_OVERLAP: 'PLAYER_OVERLAP', PLAYER_REST: 'REST_TIME', COURT_OVERLAP: 'COURT_CAPACITY' };

interface LedgerConflictView { matchId: string; code: string; conflictingMatchId: string | null; personId: string | null; overridable: boolean }

/** A ledger conflict in the old SCHEDULE_CONFLICT shape, which the web app reads until 3c. It names tournament players, not persons. */
const oldConflict = async (ctx: RequestContext, ms: MatchStateRecord, err: ApiError): Promise<{ error: ApiError; overridable: boolean }> => {
  const list = (err.extensions?.conflicts ?? []) as LedgerConflictView[];
  const regs = [ms.participant1Id, ms.participant2Id].filter((r): r is string => Boolean(r));
  const playerOf = new Map([...(await personsOfRegistrations(ctx, ms.tournamentId, regs)).values()].flat().map((p) => [p.personId, p.playerId]));
  const conflicts = list.map((c) => ({
    matchId: c.conflictingMatchId ?? c.matchId,
    reason: OLD_REASONS[c.code] ?? c.code,
    detail: `${c.code}${c.personId ? ` for player ${playerOf.get(c.personId) ?? c.personId}` : ''}.`,
    ...(c.personId ? { playerId: playerOf.get(c.personId) ?? c.personId } : {}),
  }));
  return {
    error: new ApiError(409, 'SCHEDULE_CONFLICT', { detail: err.detail, errors: conflicts.map((c) => ({ pointer: '/plannedStartAt', code: c.reason, detail: c.detail })), extensions: { conflicts } }),
    overridable: list.length > 0 && list.every((c) => c.overridable),
  };
};

export const updateMatchSchedule = async (ctx: RequestContext, tournamentId: string, matchId: string, request: Schema<'MatchScheduleUpdate'>): Promise<ApiResponse> => {
  const ms = await loadOpenMatch(ctx, tournamentId, matchId);
  const venue = await tournamentVenue(ctx, tournamentId);
  const current = await dayOfMatch(ctx, venue, matchId);
  const slot: LedgerSlot | undefined = current?.ledger.slots[matchId];
  const respond = async (run: LedgerRun): Promise<ApiResponse> => matchView(ms, run);

  if (request.plannedStartAt === null || (request.plannedStartAt === undefined && request.plannedCourtId === null)) {
    if (!current) return matchView(ms, null);
    return runLedgerCommand(ctx, unflagged(removeDecision(ctx, matchId), [matchId]), { ...FRESH, tournamentId, day: current.ledger.day, respond });
  }

  const courtId = request.plannedCourtId ?? slot?.courtId;
  // Never pick a court for the caller (planner ruling): a time without a court is refused.
  if (!courtId) throw errors.unprocessable('COURT_REQUIRED', 'A planned time needs a court: send plannedCourtId.');
  if (!(await ctx.deps.repos.courts.get(venue.venueId, courtId))) throw errors.unprocessable('UNKNOWN_COURT', 'The planned court does not exist.');
  const startAt = request.plannedStartAt ?? (slot && current ? minutesToIso(dayClock(current.ledger.day, venue.timeZone).dayStart, slot.start) : undefined);
  if (!startAt) throw errors.unprocessable('TIME_REQUIRED', 'An unplanned match needs a time: send plannedStartAt.');
  const start = wholeMinute(startAt);
  // The match keeps its planned length; an unplanned one takes the tournament's match duration.
  const length = slot ? (slot.end - slot.start) * MINUTE : durationMinutes(venue.tournament.settings as Record<string, unknown> | undefined) * MINUTE;
  const day = dayOfInstant(new Date(start).toISOString(), venue.timeZone);
  const placement: Schema<'ScheduleSlotPlacement'> = { courtId, startAt: new Date(start).toISOString(), endAt: new Date(start + length).toISOString() };

  // A match moving to another day leaves its old one first. Two commands, not one transaction: if the second fails the
  // match is left unplanned, and the caller retries.
  if (current && current.ledger.day !== day) {
    await runLedgerCommand(ctx, unflagged(removeDecision(ctx, matchId), [matchId]), { ...FRESH, tournamentId, day: current.ledger.day, idempotent: false, respond: ignored });
  }
  const locked = request.lockedTime ?? slot?.flags.includes('L') ?? false;
  const place = (override: boolean): Promise<ApiResponse> =>
    runLedgerCommand(
      ctx,
      chain([
        unflagged(placeDecision(ctx, matchId, override ? { ...placement, override: { reason: 'force (updateMatchSchedule)' } } : placement), [matchId]),
        (input) => locksDecision(ctx, { matchIds: [matchId], locked })(input),
      ]),
      { ...FRESH, tournamentId, day, respond },
    );
  try {
    // force lifts PLAYER_REST only, and only for organizers.
    return await place(request.force === true && isOrganizerLevel(ctx));
  } catch (err) {
    if (!(err instanceof ApiError) || err.status !== 409 || !Array.isArray(err.extensions?.conflicts)) throw err;
    const old = await oldConflict(ctx, ms, err);
    if (request.force === true && !isOrganizerLevel(ctx) && old.overridable) throw errors.forbidden('FORCE_NOT_ALLOWED', 'Only organizers can override schedule conflicts.');
    throw old.error;
  }
};

export const unscheduleMatch = async (ctx: RequestContext, tournamentId: string, matchId: string): Promise<ApiResponse> => {
  const ms = await loadOpenMatch(ctx, tournamentId, matchId);
  const current = await dayOfMatch(ctx, await tournamentVenue(ctx, tournamentId), matchId);
  if (!current) return matchView(ms, null);
  return runLedgerCommand(ctx, unflagged(removeDecision(ctx, matchId), [matchId]), { ...FRESH, tournamentId, day: current.ledger.day, respond: async (run) => matchView(ms, run) });
};

// ------------------------------------------------------------------ DELETE /schedule

/** Removes this tournament's slots of open matches, day by day (drafts only unless includePublished). */
export const clearSchedule = async (ctx: RequestContext, tournamentId: string, options: { categoryId?: string; includePublished: boolean }): Promise<ApiResponse> => {
  const venue = await tournamentVenue(ctx, tournamentId);
  if (options.categoryId) await loadCategory(ctx, tournamentId, options.categoryId);
  const days = await ownDays(ctx, venue);
  const response: ApiResponse = { status: 204 };
  for (const [index, stored] of days.entries()) {
    await runLedgerCommand(
      ctx,
      async (input) => {
        const live = new Set(input.rules.liveMatchIds ?? []);
        const states = new Map(input.states.map((m) => [m.apiMatchId, m]));
        const open = (id: string): boolean => {
          const ms = states.get(id);
          return !live.has(id) && !(ms && (isFinal(ms.status) || ms.status === 'in_progress'));
        };
        const targets = Object.entries(input.read.ledger.slots)
          .filter(([id, slot]) => slot.owner === input.own && (!options.categoryId || slot.categoryId === options.categoryId) && (options.includePublished || !slot.flags.includes('P')) && open(id))
          .map(([id]) => id);
        if (targets.length === 0) return null;
        const result = await applied(ctx, input, applyLedgerChanges(withoutFlags(input.read.ledger, targets), Object.fromEntries(targets.map((id) => [id, null])), input.rules));
        return {
          next: result.ledger,
          changed: result.changed,
          audit: {
            action: 'schedule.cleared',
            entityId: tournamentId,
            description: `Schedule cleared on ${input.day.day} (${targets.length} matches${options.includePublished ? ', published included' : ''}).`,
            metadata: { categoryId: options.categoryId ?? null, includePublished: options.includePublished, matchIds: targets },
          },
        };
      },
      { ...FRESH, tournamentId, day: stored.ledger.day, idempotent: index === days.length - 1, respond: async () => response },
    );
  }
  return response;
};

// ------------------------------------------------------------------ POST /schedule/publish

/**
 * Publishes the drafts of each category (the requested ones, else every one with drafts) on every venue day holding
 * them, days in date order, one transaction per day. Stops at the first failing day; a repeat call skips what is
 * already published. `scheduleVersion` is accepted and ignored (planner ruling).
 */
export const publishSchedule = async (ctx: RequestContext, tournamentId: string, request: Schema<'SchedulePublishRequest'>): Promise<ApiResponse> => {
  const venue = await tournamentVenue(ctx, tournamentId);
  const requested = request.categoryIds && request.categoryIds.length > 0 ? new Set(request.categoryIds) : null;
  if (requested) for (const c of requested) await loadCategory(ctx, tournamentId, c);
  const own = competitionToken(venue.tournament);
  const isDraft = (slot: LedgerSlot): boolean => slot.owner === own && !slot.flags.includes('P') && (!requested || requested.has(slot.categoryId));
  const days = (await ownDays(ctx, venue)).filter((s) => Object.values(s.ledger.slots).some(isDraft));
  if (days.length === 0) throw errors.conflict('NO_DRAFT_SCHEDULE', 'There is no draft schedule to publish.');
  const publishedAt = ctx.now.toISOString();
  // Per day, so a STALE_WRITE retry recounts its day instead of adding to it.
  const counts = new Map<string, number>();
  const respond = async (): Promise<ApiResponse> => {
    const result: Schema<'SchedulePublishResult'> = { publishedCount: [...counts.values()].reduce((a, b) => a + b, 0), publishedAt, scheduleVersion: request.scheduleVersion };
    return json(200, result);
  };
  let response: ApiResponse = await respond();
  for (const [index, stored] of days.entries()) {
    const day = stored.ledger.day;
    response = await runLedgerCommand(
      ctx,
      async (input) => {
        const categories = [...new Set(Object.values(input.read.ledger.slots).filter(isDraft).map((s) => s.categoryId))];
        const change = await chain(
          categories.map((c) => publishDecision(ctx, c, true)),
          (changed) => ({ action: 'schedule.published', entityId: tournamentId, description: `Schedule published on ${day} (${changed.length} matches).`, metadata: { categoryIds: categories, matchIds: changed } }),
        )(input);
        counts.set(day, change?.changed.length ?? 0);
        return change;
      },
      { ...FRESH, tournamentId, day, idempotent: index === days.length - 1, respond },
    );
  }
  return response;
};

// ------------------------------------------------------------------ POST /schedule

/**
 * One venue day per request, on every court of the venue the tournament may use (its own windows bound a managed
 * court). `courtIds`, `respectLockedTimes` and `includePublished` are ignored: locked and published slots stay put.
 */
export const generateSchedule = async (ctx: RequestContext, tournamentId: string, request: Schema<'ScheduleGenerationRequest'>): Promise<ApiResponse> => {
  const venue = await tournamentVenue(ctx, tournamentId);
  const start = wholeMinute(request.startTime);
  const end = request.endTime ? Math.floor(Date.parse(request.endTime) / MINUTE) * MINUTE : null;
  if (end !== null && end <= start) throw errors.unprocessable('INVALID_TIME_WINDOW', 'endTime must be after startTime.');
  const startAt = new Date(start).toISOString();
  const day = dayOfInstant(startAt, venue.timeZone);
  if (end !== null && dayOfInstant(new Date(end - 1).toISOString(), venue.timeZone) !== day) {
    throw errors.unprocessable('MULTI_DAY_NOT_SUPPORTED', 'A schedule run covers one venue day: end it on the day it starts, and run each day on its own.');
  }
  let result: Omit<Schema<'ScheduleResult'>, 'scheduleVersion'> | null = null;
  return runLedgerCommand(
    ctx,
    async (input) => {
      const plan = await planVenueDay(ctx, input, {
        categoryIds: request.categoryIds,
        ...(request.levelIds ? { levelIds: request.levelIds } : {}),
        mode: 'sequential',
        startAt,
        ...(end !== null ? { endAt: new Date(end).toISOString() } : {}),
        ...(request.matchDurationMinutes !== undefined ? { matchDurationMinutes: request.matchDurationMinutes } : {}),
        ...(request.minRestTimeMinutes !== undefined ? { minRestMinutes: request.minRestTimeMinutes } : {}),
        ...(request.bufferMinutes !== undefined ? { bufferMinutes: request.bufferMinutes } : {}),
        sharedCourts: true,
      });
      result = {
        scheduledCount: plan.result.assignments.length,
        unscheduled: plan.unscheduled.map((u) => ({ matchId: u.matchId, reason: u.reason })),
        waitedForFeeders: plan.waitedForFeeders,
        minRestTimeMinutes: plan.restMinutes,
      };
      return generateChange(ctx, input, plan, {
        action: 'schedule.generated',
        entityId: tournamentId,
        description: `Draft schedule for ${day}: ${plan.result.assignments.length} planned, ${plan.unscheduled.length} unscheduled.`,
        metadata: { categoryIds: request.categoryIds, planned: plan.result.assignments.length, unscheduled: plan.unscheduled.length },
      });
    },
    { ...FRESH, tournamentId, day, respond: async (run) => json(200, { ...result, scheduleVersion: run.next.version }) },
  );
};
