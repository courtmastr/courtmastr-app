// Venue-day preview and generate (spec 03 PR 3b-3): the court-aware planner over one venue day of the ledger.
// Candidates are the open matches of the requested categories (and levels); people come from `personIds`, else from the
// registrations. Every other slot of the day (other events, other categories, and locked, published or live slots) is
// an obstacle, the tournament's court windows bound each court, and a knockout match whose players are not known yet
// is planned after its feeders plus the rest. Generate writes the plan as one ledger command: drafts of the candidates
// that the plan leaves out are removed, and every match new to the day is claimed for it first, at the version the
// save writes (a generate can plan more matches than a transaction holds).
import type { Schema } from '@courtmastr/api-types';
import {
  applyLedgerChanges,
  buildScheduleRecommendations,
  computeFeeders,
  planSchedulePreview,
  plannerCourtWindows,
  plannerObstacles,
  slotsFromPlan,
  type FeederStageType,
  type LedgerSlot,
  type SchedulePlannerCategory,
  type SchedulePlannerMode,
  type SchedulePlannerResult,
} from '@courtmastr/domain';
import type { RequestContext } from '../context';
import { bracketKeys, scopeOf } from '../data/bracket/scope';
import { id, keys } from '../data/keys';
import { isConditionalCheckFailed } from '../data/table';
import { body, json } from '../handler-support';
import { ApiError, errors } from '../http/problem';
import type { ApiResponse } from '../http/types';
import { fromMatchStateItem, isFinal, type MatchStateRecord } from '../matches/match-state';
import { loadCategory } from '../matches/support';
import { etag } from '../middleware/conditional';
import { personsOfRegistrations } from '../workspace/persons';
import { applied, claimCondition, otherDay, runLedgerCommand, staleClaimOf, type CommandChange, type CommandInput } from './commands';
import { claimValue, minutesToIso, PLAN_CLAIM_ATTRIBUTE, type StoredLedger } from './ledger-store';
import { bufferMinutes, durationMinutes, timeRange, venueDayView } from './venue-day';

export interface ScheduleRunRequest {
  readonly categoryIds: readonly string[];
  readonly levelIds?: readonly string[];
  readonly mode: SchedulePlannerMode;
  readonly startAt: string;
  readonly endAt?: string;
  readonly matchDurationMinutes?: number;
  readonly minRestMinutes?: number;
  readonly bufferMinutes?: number;
  readonly courtIds?: readonly string[];
  /** Every category may use every court, in priority order (the deprecated generateSchedule). */
  readonly sharedCourts?: boolean;
}

export interface Unscheduled {
  readonly matchId: string;
  readonly categoryId: string;
  readonly reason: string;
}

export interface DayPlan {
  readonly result: SchedulePlannerResult;
  /** Planner reasons plus the matches left out before planning (planned on another venue day). */
  readonly unscheduled: readonly Unscheduled[];
  /** The planner's candidates: their drafts are replaced by the plan. */
  readonly candidateIds: ReadonlySet<string>;
  readonly peopleByMatch: Readonly<Record<string, string[]>>;
  readonly states: ReadonlyMap<string, MatchStateRecord>;
  /** Another day's stale claim on a candidate, which the claim may replace. */
  readonly staleClaims: ReadonlyMap<string, string>;
  /** Planned matches that wait for feeders. */
  readonly waitedForFeeders: number;
  readonly restMinutes: number;
  /** The run's start on the day (an instant). */
  readonly startAt: Date;
}

interface Candidates {
  readonly states: MatchStateRecord[];
  readonly claims: Map<string, unknown>;
  /** `${scope}#${stageId}` to the brackets-manager stage type. */
  readonly stageTypes: Map<string, string>;
}

const stageKey = (scope: string, stageId: string): string => `${scope}#${stageId}`;

/** Every MatchState of the category (or of the given levels), with its raw plan claim, and the stage types. */
const loadCandidates = async (ctx: RequestContext, tournamentId: string, categoryId: string, levelIds: readonly string[] | undefined, out: Candidates): Promise<void> => {
  const prefixes = levelIds && levelIds.length > 0 ? levelIds.map((l) => bracketKeys.scopePrefix(scopeOf(categoryId, l))) : [`S#${id(categoryId)}#`];
  for (const prefix of prefixes) {
    const items = await ctx.deps.table.queryAll({
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
      ExpressionAttributeValues: { ':pk': keys.bracketPartition(tournamentId), ':prefix': prefix },
      ConsistentRead: true,
    });
    for (const item of items) {
      if (item.type === 'MatchState') {
        const ms = fromMatchStateItem(item);
        out.states.push(ms);
        out.claims.set(ms.apiMatchId, item[PLAN_CLAIM_ATTRIBUTE]);
      } else if (item.type === 'BracketRecord' && item.table === 'stage') {
        const data = item.data as { id?: unknown; type?: unknown } | undefined;
        if (data && typeof data.type === 'string') out.stageTypes.set(stageKey(String(item.scope), String(data.id)), data.type);
      }
    }
  }
};

const feederStageType = (type: string | undefined): FeederStageType => (type === 'single_elimination' || type === 'double_elimination' ? type : 'round_robin');

/** Courts split evenly in priority order (parallel modes); the deprecated route shares them all. */
const plannerCategories = (request: ScheduleRunRequest, courts: number): SchedulePlannerCategory[] =>
  request.categoryIds.map((categoryId, i) => {
    const share = Math.floor(courts / request.categoryIds.length) + (i < courts % request.categoryIds.length ? 1 : 0);
    return { categoryId, priority: i + 1, minCourts: request.sharedCourts || request.mode === 'sequential' ? 0 : share, allowBorrowedCourts: request.mode !== 'parallel_locked' };
  });

const isFixed = (flags: string | undefined): boolean => /[LP]/.test(flags ?? '');

/** Plans the request over the venue day as read. Writes nothing. */
export const planVenueDay = async (ctx: RequestContext, input: CommandInput, request: ScheduleRunRequest): Promise<DayPlan> => {
  const { day, read, own, rules } = input;
  const ledger = read.ledger;
  const tournamentId = day.tournament.id;
  for (const categoryId of request.categoryIds) await loadCategory(ctx, tournamentId, categoryId);
  const courts = await ctx.deps.repos.courts.list(day.venueId);
  const byId = new Map(courts.map((c) => [c.id, c]));
  const selected = request.courtIds ?? courts.map((c) => c.id);
  const unknown = selected.filter((c) => !byId.has(c));
  if (unknown.length > 0) throw errors.unprocessable('UNKNOWN_COURT', `Unknown courts: ${unknown.join(', ')}.`);
  const usable = selected.filter((c) => byId.get(c)?.status !== 'maintenance');
  if (usable.length === 0) throw errors.unprocessable('NO_USABLE_COURTS', 'Every selected court is in maintenance.');
  const { start, end } = timeRange(day, request.startAt, request.endAt ?? minutesToIso(day.dayStart, day.dayMinutes));

  const loaded: Candidates = { states: [], claims: new Map(), stageTypes: new Map() };
  for (const categoryId of request.categoryIds) await loadCandidates(ctx, tournamentId, categoryId, request.levelIds, loaded);
  const states = new Map(loaded.states.map((ms) => [ms.apiMatchId, ms]));
  const open = loaded.states.filter((ms) => (ms.status === 'scheduled' || ms.status === 'ready') && !ms.bye);

  // One venue day per match: a candidate another day plans stays there.
  const unscheduled: Unscheduled[] = [];
  const staleClaims = new Map<string, string>();
  const ledgers = new Map<string, Promise<StoredLedger>>();
  const plannable: MatchStateRecord[] = [];
  for (const ms of open) {
    if (ledger.slots[ms.apiMatchId]?.owner === own) {
      plannable.push(ms);
      continue;
    }
    const claim = loaded.claims.get(ms.apiMatchId);
    try {
      const stale = await staleClaimOf(ctx, input, ms.apiMatchId, claim, ledgers);
      // Planned before claims existed: the plan copy names the other day.
      if (claim === undefined && ms.plannedStartAt && ms.planDay && ms.planDay !== day.day) throw otherDay(ms.apiMatchId);
      if (stale) staleClaims.set(ms.apiMatchId, stale);
      plannable.push(ms);
    } catch (err) {
      if (!(err instanceof ApiError) || err.code !== 'MATCH_PLANNED_ON_OTHER_DAY') throw err;
      unscheduled.push({ matchId: ms.apiMatchId, categoryId: ms.categoryId, reason: 'PLANNED_ON_OTHER_DAY' });
    }
  }

  const settings = day.tournament.settings as Record<string, unknown> | undefined;
  const duration = request.matchDurationMinutes ?? durationMinutes(settings);
  const rest = request.minRestMinutes ?? rules.restMinutes;
  const feeders = computeFeeders(
    loaded.states.map((ms) => ({
      id: ms.apiMatchId,
      scope: ms.scope,
      stageId: ms.stageId,
      stageType: feederStageType(loaded.stageTypes.get(stageKey(ms.scope, ms.stageId))),
      bracket: ms.bracket,
      round: ms.round,
      matchNumber: ms.matchNumber,
    })),
  );
  // Feeders still to be decided. A match playing now ends at its estimate: no earlier than now, nor than its start plus
  // the match length. One with no slot passes the estimate as its feeder end; one with a slot keeps it, stretched to the
  // estimate when it started late, so its court, its players and the rest before its winner's next match all hold.
  const openFeeders = (matchId: string): string[] => (feeders.get(matchId) ?? []).filter((f) => states.has(f) && !isFinal(states.get(f)?.status ?? 'completed'));
  const liveEnds = new Map<string, Date>();
  for (const ms of loaded.states) {
    if (ms.status !== 'in_progress') continue;
    const startedAt = ms.startedAt ? Date.parse(ms.startedAt) : ctx.now.getTime();
    liveEnds.set(ms.apiMatchId, new Date(Math.max(ctx.now.getTime(), startedAt + duration * 60_000)));
  }
  const feederEndTimes: Record<string, Date> = Object.fromEntries([...liveEnds].filter(([matchId]) => !ledger.slots[matchId]));

  const regs = plannable.flatMap((ms) => (ms.personIds ? [] : [ms.participant1Id, ms.participant2Id])).filter((r): r is string => Boolean(r));
  const byReg = regs.length > 0 ? await personsOfRegistrations(ctx, tournamentId, regs) : new Map<string, { personId: string }[]>();
  const peopleByMatch: Record<string, string[]> = Object.fromEntries(
    plannable.map((ms) => [ms.apiMatchId, ms.personIds ?? [...new Set([ms.participant1Id, ms.participant2Id].flatMap((r) => (r ? (byReg.get(r) ?? []).map((p) => p.personId) : [])))]]),
  );

  const candidateIds = new Set(plannable.map((ms) => ms.apiMatchId));
  const live = new Set(rules.liveMatchIds ?? []);
  const replanned = (matchId: string): boolean => candidateIds.has(matchId) && !isFixed(ledger.slots[matchId]?.flags) && !live.has(matchId);
  const startAt = new Date(day.dayStart.getTime() + start * 60_000);
  const result = planSchedulePreview({
    tournamentId,
    startAt,
    courtIds: usable,
    mode: request.mode,
    matchDurationMinutes: duration,
    courtBreakMinutes: request.bufferMinutes ?? bufferMinutes(settings),
    playerBreakMinutes: rest,
    categories: plannerCategories(request, usable.length),
    matches: plannable.map((ms) => ({
      id: ms.apiMatchId,
      categoryId: ms.categoryId,
      participantIds: peopleByMatch[ms.apiMatchId],
      roundNumber: ms.round,
      status: 'pending',
      // The planner orders a round by createdAt: the match number keeps bracket order.
      createdAt: new Date(ms.matchNumber),
      ...(openFeeders(ms.apiMatchId).length > 0 ? { feederIds: openFeeders(ms.apiMatchId) } : {}),
    })),
    // Every slot the plan does not replace holds its court and people, other events' included.
    existingAssignments: plannerObstacles(ledger, [], day.dayStart)
      .filter((o) => !replanned(o.matchId))
      .map((o) => {
        const liveEnd = liveEnds.get(o.matchId);
        return liveEnd && o.plannedEndAt && liveEnd > o.plannedEndAt ? { ...o, plannedEndAt: liveEnd } : o;
      }),
    courtWindows: plannerCourtWindows(ledger, usable, own, day.dayStart, start, end),
    feederEndTimes,
  });
  const waiting = new Set(plannable.filter((ms) => openFeeders(ms.apiMatchId).length > 0).map((ms) => ms.apiMatchId));
  return {
    result,
    unscheduled: [...unscheduled, ...result.unscheduled.map((u) => ({ matchId: u.matchId, categoryId: u.categoryId, reason: u.reason }))],
    candidateIds,
    peopleByMatch,
    states,
    staleClaims,
    waitedForFeeders: result.assignments.filter((a) => waiting.has(a.matchId)).length,
    restMinutes: rest,
    startAt,
  };
};

const CLAIM_CHUNK = 25;

/**
 * Claims every match new to the day before the save, at the version the save will write: until the ledger reaches that
 * version no other day treats the claim as stale, and a racing command on this day makes the save fail.
 */
const claimAhead = async (ctx: RequestContext, input: CommandInput, plan: DayPlan, matchIds: readonly string[]): Promise<void> => {
  const now = ctx.now.toISOString();
  const value = claimValue(input.day.day, input.read.ledger.version + 1);
  for (let i = 0; i < matchIds.length; i += CLAIM_CHUNK) {
    await Promise.all(
      matchIds.slice(i, i + CLAIM_CHUNK).map(async (matchId) => {
        const ms = plan.states.get(matchId) as MatchStateRecord;
        const parts = claimCondition(input.day.day, value, now, plan.staleClaims.get(matchId));
        try {
          await ctx.deps.table.update({
            Key: bracketKeys.matchState(ms.tournamentId, ms.scope, ms.bracketMatchId),
            UpdateExpression: 'SET #claim = :claim',
            ConditionExpression: parts.condition,
            ExpressionAttributeNames: parts.names,
            ExpressionAttributeValues: parts.values,
          });
        } catch (err) {
          if (isConditionalCheckFailed(err)) throw otherDay(matchId);
          throw err;
        }
      }),
    );
  }
};

/** The ledger change for a plan: candidates' drafts the plan leaves out go, planned matches take their slots. */
export const generateChange = async (ctx: RequestContext, input: CommandInput, plan: DayPlan, audit: CommandChange['audit']): Promise<CommandChange | null> => {
  const { read, own, rules } = input;
  const ledger = read.ledger;
  const live = new Set(rules.liveMatchIds ?? []);
  const fixed = (matchId: string): boolean => isFixed(ledger.slots[matchId]?.flags) || live.has(matchId);
  const planned = slotsFromPlan(plan.result.assignments, { ...plan.peopleByMatch }, input.day.dayStart, own);
  const changes: Record<string, LedgerSlot | null> = {};
  for (const [matchId, slot] of Object.entries(ledger.slots)) {
    if (slot.owner === own && plan.candidateIds.has(matchId) && !fixed(matchId) && !(matchId in planned)) changes[matchId] = null;
  }
  for (const [matchId, slot] of Object.entries(planned)) {
    if (fixed(matchId)) continue;
    const prev = ledger.slots[matchId];
    if (prev && prev.courtId === slot.courtId && prev.start === slot.start && prev.end === slot.end) continue;
    changes[matchId] = { ...slot, flags: prev?.flags ?? '' };
  }
  if (Object.keys(changes).length === 0) return null;
  const result = await applied(ctx, input, applyLedgerChanges(ledger, changes, rules));
  await claimAhead(ctx, input, plan, Object.keys(changes).filter((matchId) => changes[matchId] && !ledger.slots[matchId]));
  return { next: result.ledger, changed: result.changed, audit };
};

// ------------------------------------------------------------------ routes

/** What generate would do; writes nothing. */
export const previewVenueDaySchedule = (ctx: RequestContext): Promise<ApiResponse> => {
  let preview: Schema<'VenueDaySchedulePreview'> | null = null;
  return runLedgerCommand(
    ctx,
    async (input) => {
      const request = body<Schema<'VenueDayScheduleRequest'>>(ctx);
      const plan = await planVenueDay(ctx, input, request);
      const dated = plan.result.assignments.map((a) => ({ ...a, participantIds: plan.peopleByMatch[a.matchId] ?? [], plannedStartAt: new Date(a.plannedStartAt), plannedEndAt: new Date(a.plannedEndAt) }));
      const recommendations = buildScheduleRecommendations({
        startAt: plan.startAt,
        courtIds: [...new Set(dated.map((a) => a.courtId))],
        matchDurationMinutes: request.matchDurationMinutes ?? durationMinutes(input.day.tournament.settings as Record<string, unknown> | undefined),
        playerBreakMinutes: plan.restMinutes,
        minCourtIdleMinutesToReport: 30,
        assignments: dated,
        candidates: dated,
      });
      preview = {
        basedOnVersion: input.read.ledger.version,
        assignments: plan.result.assignments.map((a) => ({ matchId: a.matchId, categoryId: a.categoryId, courtId: a.courtId, startAt: a.plannedStartAt, endAt: a.plannedEndAt, borrowedCourt: a.borrowedCourt })),
        unscheduled: [...plan.unscheduled],
        recommendations: recommendations.map((r) => ({ type: r.type, message: r.message, affectedCategoryIds: r.affectedCategoryIds, affectedMatchIds: r.affectedMatchIds, confidence: r.confidence })),
      };
      return null;
    },
    // A preview needs no If-Match: it says which version it was based on.
    { fresh: true, respond: async (run) => json(200, preview, { etag: etag(run.next.version) }) },
  );
};

export const generateVenueDaySchedule = (ctx: RequestContext): Promise<ApiResponse> => {
  let unscheduled: readonly Unscheduled[] = [];
  return runLedgerCommand(
    ctx,
    async (input) => {
      const request = body<Schema<'VenueDayScheduleRequest'>>(ctx);
      const plan = await planVenueDay(ctx, input, request);
      unscheduled = plan.unscheduled;
      return generateChange(ctx, input, plan, {
        action: 'schedule.generated',
        entityId: input.day.tournament.id,
        description: `Schedule generated for ${input.day.day}: ${plan.result.assignments.length} planned, ${plan.unscheduled.length} unscheduled.`,
        metadata: { categoryIds: request.categoryIds, mode: request.mode, planned: plan.result.assignments.length, unscheduled: plan.unscheduled.length },
      });
    },
    { respond: async (run) => json(200, { venueDay: await venueDayView(ctx, run.day, run.next, run.states, run.holders), unscheduled: [...unscheduled] }, { etag: etag(run.next.version) }) },
  );
};
