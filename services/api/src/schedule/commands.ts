// Venue-day ledger commands (spec 03 PR 3b-2): book and release court windows, place, remove, lock and publish slots.
// Each one reads the ledger, checks If-Match against its version, runs one domain function, and saves the next ledger
// in one transaction with the audit, the idempotency record and a bump of the tournament's USE# plans counter (so a
// venue switch that read no plan is refused, PR 344). Plan copies on MatchState are written after the commit.
import type { Schema } from '@courtmastr/api-types';
import {
  applyLedgerChanges,
  bookCourtWindow,
  lockSlots,
  placeSlot,
  publishCategory,
  releaseCourtWindow,
  unlockSlots,
  unpublishCategory,
  type LedgerConflict,
  type LedgerContext,
  type LedgerResult,
  type VenueDayLedger,
} from '@courtmastr/domain';
import type { RequestContext } from '../context';
import { keys } from '../data/keys';
import { bracketKeys } from '../data/bracket/scope';
import { transaction, type ConditionParts, type Transaction } from '../data/transaction';
import { body, json, withIdempotency } from '../handler-support';
import { ApiError, errors } from '../http/problem';
import type { ApiResponse } from '../http/types';
import { listMatchStates } from '../matches/match-list';
import { andNotBulkLeased, isFinal, type MatchStateRecord } from '../matches/match-state';
import { commandAudit, loadCategory, type AuditDetails } from '../matches/support';
import { assertVersion, etag } from '../middleware/conditional';
import { personsOfRegistrations } from '../workspace/persons';
import { claimValue, commitLedger, loadLedger, minutesToIso, parseClaim, PLAN_CLAIM_ATTRIBUTE, reconcilePlanCopies, saveLedger, competitionToken, writePlanCopies, type StoredLedger, type WindowHolder } from './ledger-store';
import { holderNamer, restMinutes, timeRange, venueDayContext, venueDayView, type VenueDayContext } from './venue-day';

export interface CommandInput {
  readonly day: VenueDayContext;
  readonly read: StoredLedger;
  readonly states: readonly MatchStateRecord[];
  /** This tournament's competition token. */
  readonly own: string;
  readonly rules: LedgerContext;
}

export interface CommandChange {
  readonly next: VenueDayLedger;
  /** Matches whose plan copy changes. */
  readonly changed: readonly string[];
  readonly holders?: Readonly<Record<string, WindowHolder>>;
  readonly audit: Omit<AuditDetails, 'entityType'>;
  /** More writes for the same transaction (the plan claim on a match). */
  readonly extra?: (tx: Transaction) => void;
}

const isLive = (ms: MatchStateRecord): boolean => !isFinal(ms.status) && (ms.status === 'in_progress' || Boolean(ms.courtId) || Boolean(ms.calledCourtId));

/** What a command left behind, for a response built before the commit. */
export interface LedgerRun {
  readonly day: VenueDayContext;
  readonly next: VenueDayLedger;
  readonly states: readonly MatchStateRecord[];
  readonly holders: Readonly<Record<string, WindowHolder>>;
}

export interface RunOptions {
  /** Default: the route's path parameters. */
  readonly tournamentId?: string;
  readonly day?: string;
  /** Legacy adapters read fresh (no If-Match) and retry a STALE_WRITE up to 3 times (spec 03 section 5). */
  readonly fresh?: boolean;
  /** The response, stored with the idempotency record. Default: the venue day as the tournament sees it. */
  readonly respond?: (run: LedgerRun) => Promise<ApiResponse>;
  /** False for one day of a multi-day legacy command, which writes its idempotency record once at the end. */
  readonly idempotent?: boolean;
}

const STALE_ATTEMPTS = 3;

/** Runs one ledger command. `decide` returns null when nothing changes: the ledger is not written and keeps its version. */
export const runLedgerCommand = async (ctx: RequestContext, decide: (input: CommandInput) => Promise<CommandChange | null>, options: RunOptions = {}): Promise<ApiResponse> => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await runOnce(ctx, decide, options);
    } catch (err) {
      if (!options.fresh || attempt >= STALE_ATTEMPTS || !(err instanceof ApiError) || err.code !== 'STALE_WRITE') throw err;
    }
  }
};

const runOnce = async (ctx: RequestContext, decide: (input: CommandInput) => Promise<CommandChange | null>, options: RunOptions): Promise<ApiResponse> => {
  const tournamentId = options.tournamentId ?? ctx.request.pathParams.tournamentId;
  const dayParam = options.day ?? ctx.request.pathParams.day;
  const now = ctx.now.toISOString();
  const day = await venueDayContext(ctx, tournamentId, dayParam);
  const read = await loadLedger(ctx.deps.table, day.venueId, dayParam);
  if (!options.fresh) assertVersion(ctx.ifMatch, read.ledger.version);
  const states = await listMatchStates(ctx, tournamentId, {});
  await reconcilePlanCopies(ctx.deps.table, read.ledger, tournamentId, day.dayStart, new Map(states.map((ms) => [ms.apiMatchId, ms])), now);
  const own = competitionToken(day.tournament);
  const rules: LedgerContext = {
    restMinutes: restMinutes(day.tournament.settings as Record<string, unknown> | undefined),
    competitionId: own,
    liveMatchIds: states.filter(isLive).map((ms) => ms.apiMatchId),
  };
  const respond = options.respond ?? (async (run: LedgerRun): Promise<ApiResponse> => json(200, await venueDayView(ctx, run.day, run.next, run.states, run.holders), { etag: etag(run.next.version) }));
  const change = await decide({ day, read, states, own, rules });
  if (!change) return respond({ day, next: read.ledger, states, holders: read.holders });

  const { next } = change;
  const response = await respond({ day, next, states, holders: change.holders ?? read.holders });
  const tx = transaction(ctx.deps.table);
  saveLedger(tx, read, next, change.holders ?? read.holders, now);
  tx.update(keys.venueUse(day.venueId, tournamentId), 'ADD plans :one', { condition: 'attribute_exists(PK)', values: { ':one': 1 } }, () =>
    errors.conflict('VENUE_CHANGED', 'The tournament moved to another venue. Reload and try again.'),
  );
  tx.put(
    commandAudit(ctx, tournamentId, {
      ...change.audit,
      entityType: 'schedule',
      metadata: { ...change.audit.metadata, venueId: day.venueId, day: dayParam, versionBefore: read.ledger.version, versionAfter: next.version },
    }),
  );
  change.extra?.(tx);
  if (options.idempotent !== false) withIdempotency(ctx, response)(tx);
  await commitLedger(tx);
  await writePlanCopies(ctx.deps.table, read.ledger, next, change.changed, day.dayStart, now);
  return response;
};

const loadVenueCourt = async (ctx: RequestContext, venueId: string, courtId: string): Promise<void> => {
  if (!(await ctx.deps.repos.courts.get(venueId, courtId))) throw errors.notFound('COURT_NOT_FOUND', 'Court not found.');
};

export const otherDay = (matchId: string): Error =>
  errors.conflict('MATCH_PLANNED_ON_OTHER_DAY', `Match ${matchId} is planned on another venue day (or its bracket is being rewritten); remove it there first, or retry.`);

/**
 * The claim condition: the match is unclaimed, or claimed by this day, or holds exactly the `stale` value another day
 * left behind. A match planned before claims existed has a plan copy (`planDay` with a planned time) but no claim; that
 * copy then stands in for the claim. A bracket flush that fenced the match refuses it too.
 */
export const claimCondition = (day: string, value: string, now: string, stale?: string): Required<ConditionParts> =>
  andNotBulkLeased(
    {
      condition: `attribute_exists(PK) AND (begins_with(#claim, :day) OR ${stale ? '#claim = :stale OR ' : ''}(attribute_not_exists(#claim) AND (attribute_not_exists(planDay) OR planDay = :day OR attribute_not_exists(plannedStartAt))))`,
      names: { '#claim': PLAN_CLAIM_ATTRIBUTE },
      values: { ':day': day, ':claim': value, ...(stale ? { ':stale': stale } : {}) },
    },
    now,
  );

/**
 * The value of another day's claim on the match once that day no longer plans it: its ledger reached the claim's version
 * with no slot of ours for the match. The caller's condition may then replace exactly that value. A claim another day
 * still plans with, or took for a generate that has not committed, is 409. `ledgers` caches the days read.
 */
export const staleClaimOf = async (
  ctx: RequestContext,
  input: Pick<CommandInput, 'day' | 'own'>,
  matchId: string,
  claim: unknown,
  ledgers: Map<string, Promise<StoredLedger>> = new Map(),
): Promise<string | undefined> => {
  const parsed = parseClaim(claim);
  if (!parsed || parsed.day === input.day.day) return undefined;
  if (!ledgers.has(parsed.day)) ledgers.set(parsed.day, loadLedger(ctx.deps.table, input.day.venueId, parsed.day));
  const other = (await ledgers.get(parsed.day) as StoredLedger).ledger;
  if (other.version < parsed.version || other.slots[matchId]?.owner === input.own) throw otherDay(matchId);
  return claim as string;
};

/** The match's people: stored on it, else resolved from its registrations. */
export const personIdsOf = async (ctx: RequestContext, ms: MatchStateRecord): Promise<string[]> => {
  if (ms.personIds) return ms.personIds;
  const regs = [ms.participant1Id, ms.participant2Id].filter((r): r is string => Boolean(r));
  const byReg = await personsOfRegistrations(ctx, ms.tournamentId, regs);
  return [...new Set(regs.flatMap((r) => (byReg.get(r) ?? []).map((p) => p.personId)))];
};

export const claimOnItem = async (ctx: RequestContext, ms: MatchStateRecord): Promise<unknown> =>
  (await ctx.deps.table.get(bracketKeys.matchState(ms.tournamentId, ms.scope, ms.bracketMatchId), { consistent: true }))?.[PLAN_CLAIM_ATTRIBUTE];

/** Claims the match for this venue day in the ledger's transaction, at the version the save writes. No ver bump. */
export const claimMatch = (tx: Transaction, ms: MatchStateRecord, input: CommandInput, now: string, stale?: string): void => {
  const parts = claimCondition(input.day.day, claimValue(input.day.day, input.read.ledger.version + 1), now, stale);
  tx.update(bracketKeys.matchState(ms.tournamentId, ms.scope, ms.bracketMatchId), 'SET #claim = :claim', parts, () => otherDay(ms.apiMatchId));
};

const ownSlot = (input: CommandInput, matchId: string): void => {
  if (input.read.ledger.slots[matchId]?.owner !== input.own) throw errors.notFound('SLOT_NOT_FOUND', `Match ${matchId} has no slot on this venue day.`);
};

/**
 * 409 with every conflict. A clash with another event's slot names neither its match nor its court nor when it ends
 * (that would say where and until when one of our people plays elsewhere): it shows our own slot's court, as the
 * venue-day read does. A holder is named only by holderNamer. `courtOf` gives the court a changed slot is going to.
 */
const conflictError = async (ctx: RequestContext, input: CommandInput, conflicts: readonly LedgerConflict[], courtOf: Readonly<Record<string, string>> = {}): Promise<ApiError> => {
  const nameOf = await holderNamer(ctx, input.day.tournament, conflicts.map((c) => c.holder), input.read.holders);
  const ours = (id: string | null): boolean => id !== null && input.read.ledger.slots[id]?.owner === input.own;
  const shown = conflicts.map((c) => {
    const foreign = c.conflictingMatchId !== null && !ours(c.conflictingMatchId);
    return {
      matchId: c.matchId,
      code: c.code,
      conflictingMatchId: foreign ? null : c.conflictingMatchId,
      courtId: foreign ? (courtOf[c.matchId] ?? input.read.ledger.slots[c.matchId]?.courtId ?? null) : c.courtId,
      personId: c.personId,
      nextFreeAt: !foreign && c.nextFreeAt !== null && Number.isFinite(c.nextFreeAt) ? minutesToIso(input.day.dayStart, c.nextFreeAt) : null,
      ...(c.holder ? { holderName: nameOf(c.holder) } : {}),
      overridable: c.overridable,
    };
  });
  return new ApiError(409, conflicts[0].code, {
    detail: `The change conflicts with the venue day: ${[...new Set(conflicts.map((c) => c.code))].join(', ')}.`,
    errors: shown.map((c) => ({ pointer: `/slots/${c.matchId}`, code: c.code })),
    extensions: { conflicts: shown },
  });
};

export const applied = async (ctx: RequestContext, input: CommandInput, result: LedgerResult, courtOf?: Readonly<Record<string, string>>): Promise<Extract<LedgerResult, { ok: true }>> => {
  if (!result.ok) throw await conflictError(ctx, input, result.conflicts, courtOf);
  return result;
};

// ------------------------------------------------------------------ windows

export const bookWindow = (ctx: RequestContext): Promise<ApiResponse> =>
  runLedgerCommand(ctx, async (input) => {
    const request = body<Schema<'CourtWindowRequest'>>(ctx);
    await loadVenueCourt(ctx, input.day.venueId, request.courtId);
    const { start, end } = timeRange(input.day, request.startAt, request.endAt);
    const id = ctx.deps.ids.next();
    const result = bookCourtWindow(input.read.ledger, { id, courtId: request.courtId, holder: input.own, start, end });
    if (!result.ok) {
      const nameOf = await holderNamer(ctx, input.day.tournament, [result.holder], input.read.holders);
      throw new ApiError(409, result.code, {
        detail: 'Another event holds this court at that time.',
        extensions: { holderName: nameOf(result.holder), courtId: result.courtId, until: minutesToIso(input.day.dayStart, result.until) },
      });
    }
    const tournament = input.day.tournament;
    return {
      next: result.ledger,
      changed: [],
      holders: { ...input.read.holders, [id]: { kind: tournament.kind === 'league' ? 'league' : 'tournament', id: tournament.id, name: tournament.name } },
      audit: { action: 'schedule.window_booked', entityId: id, description: `Court ${request.courtId} booked ${request.startAt} to ${request.endAt}.`, metadata: { windowId: id, courtId: request.courtId } },
    };
  });

export const releaseWindow = (ctx: RequestContext): Promise<ApiResponse> =>
  runLedgerCommand(ctx, async (input) => {
    const { windowId } = ctx.request.pathParams;
    const window = input.read.ledger.windows.find((w) => w.id === windowId);
    // The domain does not know who asks: only this tournament's own windows can be released here.
    if (!window || window.holder !== input.own) throw errors.notFound('WINDOW_NOT_FOUND', 'Court window not found.');
    const ownIds = Object.keys(input.read.ledger.slots).filter((id) => input.read.ledger.slots[id].owner === input.own);
    const result = releaseCourtWindow(input.read.ledger, windowId, ownIds);
    if (!result.ok) {
      if (result.code === 'WINDOW_NOT_FOUND') throw errors.notFound('WINDOW_NOT_FOUND', 'Court window not found.');
      throw new ApiError(409, 'OUTSIDE_WINDOW', { detail: 'Matches are planned inside this window; move them first.', extensions: { matchIds: result.matchIds } });
    }
    const { [windowId]: _released, ...holders } = input.read.holders;
    return {
      next: result.ledger,
      changed: [],
      holders,
      audit: { action: 'schedule.window_released', entityId: windowId, description: `Court ${window.courtId} window released.`, metadata: { windowId, courtId: window.courtId } },
    };
  });

// ------------------------------------------------------------------ slots

export const placeMatchSlot = (ctx: RequestContext): Promise<ApiResponse> =>
  runLedgerCommand(ctx, placeDecision(ctx, ctx.request.pathParams.matchId, body<Schema<'ScheduleSlotPlacement'>>(ctx)));

export type Decide = (input: CommandInput) => Promise<CommandChange | null>;

/** Places an unscheduled match or moves its slot (placeScheduleSlot, and the legacy updateMatchSchedule). */
export const placeDecision = (ctx: RequestContext, matchId: string, request: Schema<'ScheduleSlotPlacement'>): Decide =>
  async (input) => {
    const ms = input.states.find((m) => m.apiMatchId === matchId);
    if (!ms) throw errors.notFound('MATCH_NOT_FOUND', 'Match not found.');
    const existing = input.read.ledger.slots[matchId];
    if (existing && existing.owner !== input.own) throw errors.notFound('MATCH_NOT_FOUND', 'Match not found.');
    if (isFinal(ms.status)) throw errors.conflict('MATCH_NOT_PLAYABLE', 'A finished match cannot be scheduled.');
    await loadVenueCourt(ctx, input.day.venueId, request.courtId);
    const { start, end } = timeRange(input.day, request.startAt, request.endAt);
    if (existing && existing.courtId === request.courtId && existing.start === start && existing.end === end) return null;
    const personIds = await personIdsOf(ctx, ms);
    const stale = existing ? undefined : await staleClaimOf(ctx, input, matchId, await claimOnItem(ctx, ms));
    const override = request.override ? { reason: request.override.reason } : undefined;
    const result = await applied(
      ctx,
      input,
      placeSlot(input.read.ledger, matchId, { courtId: request.courtId, start, end, categoryId: ms.categoryId ?? '', personIds, owner: input.own }, input.rules, override),
      { [matchId]: request.courtId },
    );
    return {
      next: result.ledger,
      changed: result.changed,
      audit: {
        action: 'schedule.slot_placed',
        entityId: matchId,
        description: `Match ${matchId} planned on court ${request.courtId} at ${request.startAt}.`,
        metadata: { courtId: request.courtId, startAt: request.startAt, endAt: request.endAt, overrideReason: override?.reason ?? null, overridden: result.overridden.map((c) => c.code) },
      },
      // One venue day per match: a plan on another day is removed there first, or the two copies would fight.
      extra: (tx) => claimMatch(tx, ms, input, ctx.now.toISOString(), stale),
    };
  };

export const removeMatchSlot = (ctx: RequestContext): Promise<ApiResponse> => runLedgerCommand(ctx, removeDecision(ctx, ctx.request.pathParams.matchId));

export const removeDecision = (ctx: RequestContext, matchId: string): Decide =>
  async (input) => {
    ownSlot(input, matchId);
    // The match's claim stays: with no slot here it is stale, and another day may replace it.
    const result = await applied(ctx, input, applyLedgerChanges(input.read.ledger, { [matchId]: null }, input.rules));
    return {
      next: result.ledger,
      changed: result.changed,
      audit: { action: 'schedule.slot_removed', entityId: matchId, description: `Match ${matchId} unplanned.` },
    };
  };

export const setLocks = (ctx: RequestContext): Promise<ApiResponse> => runLedgerCommand(ctx, locksDecision(ctx, body<Schema<'ScheduleLocksRequest'>>(ctx)));

export const locksDecision = (ctx: RequestContext, request: Schema<'ScheduleLocksRequest'>): Decide =>
  async (input) => {
    for (const id of request.matchIds) ownSlot(input, id);
    const result = await applied(ctx, input, (request.locked ? lockSlots : unlockSlots)(input.read.ledger, request.matchIds, input.rules));
    if (result.changed.length === 0) return null;
    return {
      next: result.ledger,
      changed: result.changed,
      audit: {
        action: request.locked ? 'schedule.slots_locked' : 'schedule.slots_unlocked',
        entityId: input.day.tournament.id,
        description: `${result.changed.length} matches ${request.locked ? 'locked' : 'unlocked'}.`,
        metadata: { matchIds: result.changed },
      },
    };
  };

/** Publish or unpublish one category of this tournament. Only its own slots are touched, whatever another event's ids are. */
export const setCategoryPublished = (ctx: RequestContext, published: boolean): Promise<ApiResponse> =>
  runLedgerCommand(ctx, publishDecision(ctx, body<Schema<'CategoryScheduleRequest'>>(ctx).categoryId, published));

export const publishDecision = (ctx: RequestContext, categoryId: string, published: boolean): Decide =>
  async (input) => {
    await loadCategory(ctx, input.day.tournament.id, categoryId);
    const ledger = input.read.ledger;
    const scoped = { ...ledger, slots: Object.fromEntries(Object.entries(ledger.slots).filter(([, s]) => s.owner === input.own)) };
    const result = await applied(ctx, input, (published ? publishCategory : unpublishCategory)(scoped, categoryId, input.rules));
    if (result.changed.length === 0) return null;
    return {
      next: { ...result.ledger, slots: { ...ledger.slots, ...result.ledger.slots } },
      changed: result.changed,
      audit: {
        action: published ? 'schedule.category_published' : 'schedule.category_unpublished',
        entityId: categoryId,
        description: `${result.changed.length} matches ${published ? 'published' : 'unpublished'}.`,
        metadata: { categoryId, matchIds: result.changed },
      },
    };
  };
