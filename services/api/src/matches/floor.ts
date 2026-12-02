// People on the floor (competition core, slice 2a): the server half of the domain floor rules
// (packages/domain/src/floor/courts.ts). A command loads the floor it touches (courts, the matches they hold, the
// person claims of every person involved, today's attendance), runs the domain commands on it, and writes the
// difference in one transaction: each court item and each person claim item once, conditioned on what the domain
// said must still hold. Court overlap and person overlap are never overridable; rest and attendance need an
// organizer and a reason.
//
// This module owns every write to a court's `currentMatch`/`onDeck` and to a person claim. `Floor.release` is the one
// release function: completion, reset, unassign, court release, delay, undo, replace, corrections and the repair all
// free courts and people through it (enforced by services/api/test/floor-release-paths.test.ts).
import {
  assignToCourt,
  callToCourt,
  completeMatch,
  replaceCall,
  resetMatch,
  startMatch as startOnCourt,
  startWithoutCourt,
  undoCall,
  vacateCourt,
  type AttendanceBook,
  type FloorCondition,
  type FloorConflict,
  type FloorMatch,
  type FloorMatchStatus,
  type FloorResult,
  type FloorRules,
  type FloorState,
  type PersonLive,
} from '@courtmastr/domain';
import type { Schema } from '@courtmastr/api-types';
import type { RequestContext } from '../context';
import { bracketKeys, parseScope } from '../data/bracket/scope';
import { keys, type TableKey } from '../data/keys';
import type { CourtCurrentMatch, CourtRecord, TournamentRecord } from '../data/repositories';
import type { Item } from '../data/table';
import { TransactionConflictError, type Transaction } from '../data/transaction';
import { ApiError, errors } from '../http/problem';
import { todayKey, withoutKeys } from '../workspace/common';
import { claimPartition, personsOfRegistrations } from '../workspace/persons';
import type { BracketSession } from './bracket-session';
import { withScopeRetry } from './bracket-session';
import { andNotBulkLeased, fromMatchStateItem, isFinal, refreshQueue, writeMatchState, type MatchStateRecord } from './match-state';
import { isOrganizerLevel, loadTournament } from './support';
import { holderOf, venueOf } from '../workspace/venues';
import { competitionToken, loadLedger, venueDayStart } from '../schedule/ledger-store';
import { dayOfInstant, holderNamer, UNNAMED_HOLDER, venueTimeZone } from '../schedule/venue-day';

type AssignmentBlocker = Schema<'AssignmentBlocker'>;

/** The person claim item (`ORG#o / CLAIM#p`). Match fields are present while the person is called or on court. */
export interface PersonClaimItem {
  readonly personId: string;
  readonly matchId?: string;
  readonly tournamentId?: string;
  readonly scope?: string;
  readonly bracketMatchId?: string;
  readonly courtId?: string;
  readonly courtName?: string;
  readonly claimedAt?: string;
  readonly lastFinishedAt?: number;
  readonly lastMatchId?: string;
}

export interface AttendanceItem {
  readonly personId: string;
  readonly playerId?: string;
  readonly dateKey: string;
  readonly disposition: 'present' | 'late' | 'absent' | 'standby' | 'withdrawn';
  readonly source?: string;
  readonly ver: number;
  readonly updatedAt?: string;
}

export interface FloorOverrideInput {
  readonly reason: string;
}

const BLOCKER_CODE: Record<string, AssignmentBlocker['code']> = {
  PLAYER_OVERLAP: 'PLAYER_BUSY',
  COURT_OVERLAP: 'COURT_BUSY',
  PLAYER_REST: 'REST_TIME',
  NOT_PRESENT: 'NOT_CHECKED_IN',
  ON_DECK_TAKEN: 'ON_DECK_TAKEN',
  WRONG_STATE: 'WRONG_STATE',
  PERSON_ON_COURT: 'PERSON_ON_COURT',
  OUTSIDE_WINDOW: 'OUTSIDE_WINDOW',
};

/** Domain status of a MatchState: ready = waiting (no court, not called), called = on deck, on_court = waiting on its court. */
export const floorStatusOf = (ms: MatchStateRecord): FloorMatchStatus => {
  if (isFinal(ms.status)) return 'done';
  if (ms.status === 'in_progress') return 'in_progress';
  if (ms.courtId) return 'on_court';
  if (ms.calledCourtId) return 'called';
  return 'ready';
};

const floorMatchOf = (ms: MatchStateRecord): FloorMatch => {
  const status = floorStatusOf(ms);
  const courtId = status === 'called' ? ms.calledCourtId : status === 'done' || status === 'ready' ? undefined : ms.courtId;
  const override = ms.floorOverride ? { override: { reason: ms.floorOverride.reason, lifted: ms.floorOverride.lifted as FloorConflict[] } } : {};
  return { id: ms.apiMatchId, personIds: [...(ms.personIds ?? [])], status, ...(courtId ? { courtId } : {}), ...override };
};

const minutes = (tournament: TournamentRecord, name: string): number => {
  const value = tournament.settings?.[name];
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
};

/** R2: the tournament requires check-in before people are called, assigned or started. */
export const requiresCheckIn = (tournament: TournamentRecord): boolean => tournament.settings?.requireCheckIn === true;

/** True when the tournament recorded any attendance on `day` (the transition turns `requireCheckIn` on for such tournaments). */
export const attendanceRecorded = async (ctx: RequestContext, tournamentId: string, day: string): Promise<boolean> => {
  const page = await ctx.deps.table.query({
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
    ExpressionAttributeValues: { ':pk': keys.tournamentPartition(tournamentId), ':prefix': keys.attendanceDayPrefix(day) },
    ConsistentRead: true,
    Limit: 1,
  });
  return page.items.length > 0;
};

const itemKeyOf = (c: FloorCondition): string =>
  c.item === 'window' ? 'window' : c.item === 'court' ? `court#${c.courtId}` : c.item === 'match' ? `match#${c.matchId}` : `${c.item}#${c.personId}`;

/** Keeps the first condition per item: it describes the state that was read. */
const firstPerItem = (conditions: readonly FloorCondition[]): Map<string, FloorCondition> => {
  const out = new Map<string, FloorCondition>();
  for (const c of conditions) if (!out.has(itemKeyOf(c))) out.set(itemKeyOf(c), c);
  return out;
};

class Expr {
  readonly names: Record<string, string> = {};
  readonly values: Record<string, unknown> = {};
  private n = 0;
  name(attr: string): string {
    const key = `#${attr}`;
    this.names[key] = attr;
    return key;
  }
  value(v: unknown): string {
    const key = `:v${(this.n += 1)}`;
    this.values[key] = v;
    return key;
  }
}

/** Condition on a person claim: who holds it (null = nobody) and, for a placement, that the person is rested. */
export const personConditionParts = (expected: string | null, finishedBy: number | undefined, e: Expr): string => {
  const parts = [expected === null ? 'attribute_not_exists(matchId)' : `matchId = ${e.value(expected)}`];
  if (finishedBy !== undefined) parts.push(`(attribute_not_exists(lastFinishedAt) OR lastFinishedAt <= ${e.value(finishedBy)})`);
  return parts.join(' AND ');
};

/** Condition on an attendance item: present, or the version that was read (null = no item yet). */
export const attendanceConditionParts = (c: Extract<FloorCondition, { item: 'attendance' }>, e: Expr): string => {
  if (c.present) return `${e.name('disposition')} = ${e.value('present')}`;
  if (c.version === null || c.version === undefined) return 'attribute_not_exists(PK)';
  return `${e.name('ver')} = ${e.value(c.version)}`;
};

export { Expr as FloorExpr };

const iso = (ms: number | null): string | null => (ms !== null && Number.isFinite(ms) ? new Date(ms).toISOString() : null);

export interface FloorLoadInput {
  /** The matches the command touches, as the caller read them. */
  readonly matches: readonly MatchStateRecord[];
  /** Courts to load besides the ones the matches name (the target court). */
  readonly courtIds?: readonly string[];
  /** Matches being placed (assign, call, start onto a court): their people are resolved and checked. */
  readonly place?: readonly string[];
  /**
   * League fixtures being placed hold their session locked in the same write (5a-2c), so a close or an unlock that
   * lands first refuses the placement. Off for completion and the repair, which place without putting on court.
   */
  readonly guardSession?: boolean;
}

/** Today's court windows of the venue (spec 03), in epoch ms, and the ledger item the floor write is conditioned on. */
interface FloorWindows {
  readonly day: string;
  readonly version: number;
  readonly windows: NonNullable<FloorState['windows']>;
  /** Holder token to display name, by the venue-day policy (holderNamer): never an unpublished tournament or an outside group. */
  readonly nameOf: (token: string) => string;
}

const todaysWindows = async (ctx: RequestContext, tournament: TournamentRecord, venueId: string): Promise<FloorWindows> => {
  const timeZone = await venueTimeZone(ctx, await ctx.deps.repos.venues.get(venueId));
  const day = dayOfInstant(ctx.now.toISOString(), timeZone);
  const { ledger, holders } = await loadLedger(ctx.deps.table, venueId, day);
  const origin = venueDayStart(day, timeZone).getTime();
  return {
    day,
    version: ledger.windowsVersion,
    windows: ledger.windows.map((w) => ({ ...w, start: origin + w.start * 60_000, end: origin + w.end * 60_000 })),
    nameOf: await holderNamer(ctx, tournament, ledger.windows.map((w) => w.holder), holders),
  };
};

/** The league sessions of matches that are league fixtures (their hidden category names the session). */
const sessionsOf = async (ctx: RequestContext, t: string, matches: readonly MatchStateRecord[]): Promise<string[]> => {
  const categoryIds = [...new Set(matches.map((ms) => parseScope(ms.scope)).filter((s) => s.levelId === null).map((s) => s.categoryId))];
  const categories = await Promise.all(categoryIds.map((c) => ctx.deps.repos.categories.get(t, c)));
  return [...new Set(categories.flatMap((c) => (c?.format === 'league_session' && c.leagueSessionId ? [c.leagueSessionId] : [])))];
};

export class Floor {
  private conditions: FloorCondition[] = [];
  /** League sessions of the fixtures being placed: each must still be locked when the write lands. */
  private sessions: string[] = [];
  /** Rest and attendance blockers an organizer override lifted (recorded in the audit). */
  readonly overridden: FloorConflict[] = [];
  state: FloorState;

  private constructor(
    readonly ctx: RequestContext,
    readonly tournament: TournamentRecord,
    /** The venue that owns the courts (slice 3). */
    private readonly venueId: string,
    private readonly claimPk: string,
    readonly day: string,
    readonly enforceAttendance: boolean,
    private readonly initial: FloorState,
    private readonly courts: Map<string, CourtRecord>,
    private readonly records: Map<string, MatchStateRecord>,
    private readonly resolved: Map<string, string[]>,
    private readonly names: Map<string, string>,
    private readonly claimCourtNames: Map<string, string>,
    private readonly rules: FloorRules,
    /** Matches of other competitions the caller may not see (R6): blockers say only "busy in another competition". */
    private readonly hiddenMatches: ReadonlySet<string> = new Set(),
    /** Read for a placement: the tournament must hold a court that has windows today. */
    private readonly windows: FloorWindows | null = null,
  ) {
    this.state = initial;
  }

  static async load(ctx: RequestContext, tournament: TournamentRecord, input: FloorLoadInput): Promise<Floor> {
    const t = tournament.id;
    const venueId = await venueOf(ctx, tournament);
    const records = new Map(input.matches.map((ms) => [ms.apiMatchId, ms]));
    const courtIds = new Set<string>(input.courtIds ?? []);
    for (const ms of input.matches) for (const c of [ms.courtId, ms.calledCourtId]) if (c) courtIds.add(c);
    const courtItems = courtIds.size > 0 ? await ctx.deps.table.batchGet([...courtIds].map((c) => keys.court(venueId, c)), { consistent: true }) : [];
    const courts = new Map(courtItems.map((item) => withoutKeys(item) as unknown as CourtRecord).map((c) => [c.id, c]));
    // A ref of another tournament at a shared venue only marks its court busy: its match lives in that tournament.
    const ownRefs = (c: CourtRecord): CourtCurrentMatch[] => [c.currentMatch, c.onDeck].filter((r): r is CourtCurrentMatch => r !== undefined && (holderOf(r, c) ?? t) === t);
    const refs = [...courts.values()].flatMap(ownRefs).filter((r) => !records.has(r.matchId));
    if (refs.length > 0) {
      const held = await ctx.deps.table.batchGet(refs.map((r) => bracketKeys.matchState(t, r.scope, r.bracketMatchId)), { consistent: true });
      for (const item of held) {
        const ms = fromMatchStateItem(item);
        records.set(ms.apiMatchId, ms);
      }
    }

    const placing = (input.place ?? []).map((id) => records.get(id)).filter((ms): ms is MatchStateRecord => ms !== undefined);
    // A placement checks every match live on any court against the people of its registrations, not only the claims:
    // a match placed before person claims existed has none, and the repair cannot claim a person another match held
    // at the time (PERSON_CLAIM_CONFLICT), which leaves the match with only part of its people claimed.
    const liveCourtNames = new Map<string, string>();
    const others: MatchStateRecord[] = [];
    if (placing.length > 0) {
      const live = (await ctx.deps.repos.courts.list(venueId)).flatMap((c) =>
        ownRefs(c).filter((r) => !records.has(r.matchId)).map((r) => ({ r, name: c.name })),
      );
      if (live.length > 0) {
        const items = await ctx.deps.table.batchGet(live.map(({ r }) => bracketKeys.matchState(t, r.scope, r.bracketMatchId)), { consistent: true });
        for (const item of items) {
          const ms = fromMatchStateItem(item);
          if (isFinal(ms.status) || records.has(ms.apiMatchId) || floorStatusOf(ms) === 'ready' || others.some((o) => o.apiMatchId === ms.apiMatchId)) continue;
          others.push(ms);
          const name = live.find(({ r }) => r.matchId === ms.apiMatchId)?.name;
          if (name) liveCourtNames.set(ms.apiMatchId, name);
        }
      }
    }
    const byReg = await personsOfRegistrations(
      ctx,
      t,
      [...placing, ...others].flatMap((ms) => [ms.participant1Id, ms.participant2Id]).filter((r): r is string => Boolean(r)),
    );
    const peopleOfRegs = (ms: MatchStateRecord): { personId: string; name: string }[] => [...(byReg.get(ms.participant1Id ?? '') ?? []), ...(byReg.get(ms.participant2Id ?? '') ?? [])];
    const livePeople = new Map(others.map((ms) => [ms.apiMatchId, [...new Set([...peopleOfRegs(ms).map((p) => p.personId), ...(ms.personIds ?? [])])]]));
    const resolved = new Map<string, string[]>();
    const names = new Map<string, string>();
    for (const ms of placing) {
      const people = [...(byReg.get(ms.participant1Id ?? '') ?? []), ...(byReg.get(ms.participant2Id ?? '') ?? [])];
      for (const p of people) names.set(p.personId, p.name);
      resolved.set(ms.apiMatchId, [...new Set(people.map((p) => p.personId))]);
    }
    const personIds = new Set<string>([...[...records.values()].flatMap((ms) => ms.personIds ?? []), ...[...resolved.values()].flat(), ...[...livePeople.values()].flat()]);
    const claimPk = claimPartition(tournament);
    const claimItems = personIds.size > 0 ? await ctx.deps.table.batchGet([...personIds].map((p) => keys.personClaim(claimPk, p)), { consistent: true }) : [];
    const claims = claimItems.map((item) => withoutKeys(item) as unknown as PersonClaimItem);

    const placingPeople = [...resolved.values()].flat();
    // R2: attendance gates only where the organizer requires check-in (tournament setting, default off).
    const enforceAttendance = placingPeople.length > 0 && requiresCheckIn(tournament);
    // The day (an org read when the tournament has no time zone) is only used by the attendance gate.
    const day = enforceAttendance ? await todayKey(ctx, tournament) : '';
    const attendance: AttendanceBook = {};
    if (enforceAttendance) {
      const items = await ctx.deps.table.batchGet([...new Set(placingPeople)].map((p) => keys.attendance(t, day, p)), { consistent: true });
      for (const item of items) {
        const a = withoutKeys(item) as unknown as AttendanceItem;
        attendance[a.personId] = { disposition: a.disposition, version: a.ver };
      }
    } else {
      // Check-in not required: everybody counts as present.
      for (const p of placingPeople) attendance[p] = { disposition: 'present', version: 0 };
    }

    const matches: Record<string, FloorMatch> = {};
    for (const ms of records.values()) matches[ms.apiMatchId] = floorMatchOf(ms);
    // A live match elsewhere is busy for every person of its registrations its own claims do not cover (those are
    // added from the claims below, with the court they name).
    const claimOf = new Map(claims.map((c) => [c.personId, c]));
    for (const ms of others) {
      const uncovered = (livePeople.get(ms.apiMatchId) ?? []).filter((p) => claimOf.get(p)?.matchId !== ms.apiMatchId);
      if (uncovered.length === 0) continue;
      for (const p of peopleOfRegs(ms)) if (!names.has(p.personId)) names.set(p.personId, p.name);
      matches[`live:${ms.apiMatchId}`] = { ...floorMatchOf(ms), personIds: uncovered };
    }
    // A claim held by a match this command did not load (another court, another competition of the org) is busy.
    const claimCourtNames = new Map<string, string>(liveCourtNames);
    const elsewhere = new Set(claims.filter((c) => c.matchId && !matches[c.matchId] && c.tournamentId && c.tournamentId !== t).map((c) => c.matchId as string));
    const hiddenMatches = elsewhere.size > 0 && !(await ctx.authz.isOrgAdminOrPlatformAdmin()) ? elsewhere : new Set<string>();
    for (const claim of claims) {
      if (!claim.matchId || matches[claim.matchId]) continue;
      const existing = matches[`claim:${claim.matchId}`];
      if (claim.courtName) claimCourtNames.set(claim.matchId, claim.courtName);
      matches[`claim:${claim.matchId}`] = existing
        ? { ...existing, personIds: [...existing.personIds, claim.personId] }
        : { id: claim.matchId, personIds: [claim.personId], status: claim.courtId ? 'on_court' : 'called', ...(claim.courtId ? { courtId: `elsewhere:${claim.courtId}` } : {}) };
    }
    const persons: Record<string, PersonLive> = {};
    for (const claim of claims) {
      persons[claim.personId] = {
        ...(claim.matchId ? { matchId: claim.matchId } : {}),
        ...(claim.lastFinishedAt !== undefined ? { lastFinishedAt: claim.lastFinishedAt } : {}),
        ...(claim.lastMatchId ? { lastMatchId: claim.lastMatchId } : {}),
      };
    }
    const floorCourts: FloorState['courts'] = {};
    for (const c of courts.values()) {
      floorCourts[c.id] = { id: c.id, ...(c.currentMatch ? { current: c.currentMatch.matchId } : {}), ...(c.onDeck ? { onDeck: c.onDeck.matchId } : {}) };
    }
    // Spec 03: a placement needs the tournament to hold the court now, where the court has windows today.
    const windows = placing.length > 0 ? await todaysWindows(ctx, tournament, venueId) : null;
    const state: FloorState = { courts: floorCourts, matches, persons, attendance, ...(windows ? { windows: windows.windows, windowsVersion: windows.version } : {}) };
    const rules: FloorRules = { restMinutes: minutes(tournament, 'minRestTimeMinutes') * 60_000, ...(windows ? { competitionId: competitionToken(tournament) } : {}) };
    const floor = new Floor(ctx, tournament, venueId, claimPk, day, enforceAttendance, state, courts, records, resolved, names, claimCourtNames, rules, hiddenMatches, windows);
    if (tournament.kind === 'league' && input.guardSession !== false) floor.sessions = await sessionsOf(ctx, t, placing);
    return floor;
  }

  private get now(): number {
    return this.ctx.now.getTime();
  }

  court(courtId: string): CourtRecord | undefined {
    return this.courts.get(courtId);
  }

  record(matchId: string): MatchStateRecord | undefined {
    return this.records.get(matchId);
  }

  /** The people of a match being placed, in place of the claims it held (none for a waiting match). */
  private preparePlacement(matchId: string): void {
    const match = this.state.matches[matchId];
    const people = this.resolved.get(matchId);
    if (!match || !people) return;
    this.state = { ...this.state, matches: { ...this.state.matches, [matchId]: { ...match, personIds: people } } };
  }

  private apply(result: FloorResult): void {
    if (!result.ok) throw this.conflictError(result.conflicts);
    this.state = result.state;
    this.conditions.push(...result.conditions);
    this.overridden.push(...result.overridden);
  }

  /** Server-only hard blockers: both participants known, court exists and is not in maintenance. */
  private assertPlaceable(matchId: string, courtId: string): void {
    const ms = this.records.get(matchId);
    const court = this.courts.get(courtId);
    if (!court) throw errors.notFound('COURT_NOT_FOUND', 'Court not found.');
    const blockers: AssignmentBlocker[] = [];
    if (!ms?.participant1Id || !ms.participant2Id) blockers.push({ code: 'PARTICIPANT_MISSING', soft: false, detail: 'Both participants must be known.' });
    if (court.status === 'maintenance') blockers.push({ code: 'COURT_MAINTENANCE', soft: false, detail: court.maintenanceReason ?? 'The court is in maintenance.', courtId: court.id, courtName: court.name });
    if (blockers.length > 0) throw blockerError(blockers);
  }

  private assertOverrideAllowed(): void {
    if (this.overridden.length > 0 && !isOrganizerLevel(this.ctx)) throw errors.forbidden('FORCE_NOT_ALLOWED', 'Only organizers can override rest or attendance.');
  }

  /** Put a waiting match on a free court, or walk its on-deck match on. */
  assign(matchId: string, courtId: string, override?: FloorOverrideInput): void {
    this.assertPlaceable(matchId, courtId);
    const match = this.state.matches[matchId];
    // Moving a match that is already on another court: release that court first (one transaction).
    if (match && match.status === 'on_court' && match.courtId !== courtId) this.release(matchId, { promote: false });
    this.preparePlacement(matchId);
    this.apply(assignToCourt(this.state, { matchId, courtId, now: this.now }, this.rules, override));
    this.assertOverrideAllowed();
  }

  /** Call a waiting match to a court as next up. */
  call(matchId: string, courtId: string, override?: FloorOverrideInput): void {
    this.assertPlaceable(matchId, courtId);
    this.preparePlacement(matchId);
    this.apply(callToCourt(this.state, { matchId, courtId, now: this.now }, this.rules, override));
    this.assertOverrideAllowed();
  }

  /** Replace the on-deck match of a court in one write. */
  replace(matchId: string, courtId: string, override?: FloorOverrideInput): void {
    this.assertPlaceable(matchId, courtId);
    this.preparePlacement(matchId);
    if (override) {
      const onDeck = this.state.courts[courtId]?.onDeck;
      if (!onDeck) throw this.conflictError([{ code: 'WRONG_STATE', conflictingMatchId: null, courtId, personId: null, nextFreeAt: null, overridable: false }]);
      this.release(onDeck, { promote: false });
      this.apply(callToCourt(this.state, { matchId, courtId, now: this.now }, this.rules, override));
    } else {
      this.apply(replaceCall(this.state, { matchId, courtId, now: this.now }, this.rules));
    }
    this.assertOverrideAllowed();
  }

  /** Start play on a court: the match on it, a called match walking onto an empty court, or a waiting match. */
  start(matchId: string, courtId: string, override?: FloorOverrideInput): void {
    const match = this.state.matches[matchId];
    if (match && match.status !== 'on_court') this.assign(matchId, courtId, override);
    this.apply(startOnCourt(this.state, { matchId, courtId }));
  }

  /**
   * Start play without a court (R1): the people are claimed and checked like a placement (busy, attendance, rest),
   * the claim has no court. Rest and attendance yield only to an organizer override with a reason.
   */
  startCourtless(matchId: string, override?: FloorOverrideInput): void {
    const ms = this.records.get(matchId);
    if (!ms?.participant1Id || !ms.participant2Id) throw blockerError([{ code: 'PARTICIPANT_MISSING', soft: false, detail: 'Both participants must be known.' }]);
    this.preparePlacement(matchId);
    this.apply(startWithoutCourt(this.state, { matchId, now: this.now }, this.rules, override));
    this.assertOverrideAllowed();
  }

  /** Frees the court of an in-progress match; its people stay claimed until it completes (R1). */
  vacate(matchId: string): void {
    this.apply(vacateCourt(this.state, { matchId }));
  }

  /**
   * The one release function. Frees the court field holding the match (current or on deck) and every person whose
   * claim it holds. `finish` completes it: on-deck promotion, and the finish stamped for rest when `played`.
   * A match the floor never placed (no claims, no court) releases nothing (see finishUnplaced for its rest).
   */
  release(matchId: string, outcome: { finish?: { played: boolean }; promote: boolean }): void {
    const match = this.state.matches[matchId];
    if (!match || match.status === 'ready' || match.status === 'done') return;
    if (outcome.finish) {
      const before = this.state.persons;
      const completed = completeMatch(this.state, { matchId, now: this.now });
      // Inconsistent legacy state (court item not naming the match): free what names it, no promotion.
      this.apply(completed.ok ? completed : resetMatch(this.state, { matchId }));
      if (outcome.finish.played && !completed.ok) this.stamp(match.personIds, matchId);
      if (!outcome.finish.played && completed.ok) this.restoreFinish(match.personIds, before);
      return;
    }
    if (match.status === 'called' && match.courtId) {
      this.apply(undoCall(this.state, { matchId, courtId: match.courtId }));
      return;
    }
    this.apply(resetMatch(this.state, { matchId }));
  }

  /**
   * A match played without being placed (scored with no court and no claims): its people start their rest all the
   * same. Load it with `place` so its people are resolved. Nothing to stamp without a rest rule.
   */
  finishUnplaced(matchId: string): void {
    if (this.rules.restMinutes <= 0) return;
    this.stamp(this.peopleOf(matchId), matchId);
  }

  /**
   * A court field naming a match that does not hold it (its MatchState is gone or elsewhere): freed under the
   * condition that it still names that match (court release and the repair).
   */
  releaseStale(courtId: string, field: 'current' | 'onDeck'): void {
    const court = this.state.courts[courtId];
    const value = court?.[field];
    if (!court || !value) return;
    const record = this.courts.get(courtId);
    const ref = field === 'current' ? record?.currentMatch : record?.onDeck;
    // Never free another tournament's hold at a shared venue: its match is not stale, only not ours.
    if (record && ref && (holderOf(ref, record) ?? this.tournament.id) !== this.tournament.id) return;
    this.conditions.push(field === 'current' ? { item: 'court', courtId, current: value } : { item: 'court', courtId, onDeck: value });
    const next = { ...court };
    delete next[field];
    this.state = { ...this.state, courts: { ...this.state.courts, [courtId]: next } };
  }

  /** The court record after the floor writes (the response body). */
  courtAfter(courtId: string, now: string): CourtRecord | undefined {
    const record = this.courts.get(courtId);
    if (!record) return undefined;
    const a = this.initial.courts[courtId] ?? { id: courtId };
    const b = this.state.courts[courtId] ?? { id: courtId };
    if (a.current === b.current && a.onDeck === b.onDeck) return record;
    const { currentMatch: _c, onDeck: _d, ...rest } = record;
    const keptCall = a.onDeck === b.onDeck && record.onDeck ? record.onDeck.calledAt : now;
    return {
      ...rest,
      status: b.current ? 'in_use' : record.status === 'maintenance' ? 'maintenance' : 'available',
      ...(b.current ? { currentMatch: this.ref(b.current) } : {}),
      ...(b.onDeck ? { onDeck: { ...this.ref(b.onDeck), calledAt: keptCall } } : {}),
      ver: record.ver + 1,
      updatedAt: now,
    };
  }

  /** The people of a match being placed, as resolved from its registrations. */
  peopleOf(matchId: string): string[] {
    return [...(this.resolved.get(matchId) ?? [])];
  }

  /**
   * Transition repair: claims the people of a live match (on court, playing or called) placed before person claims
   * existed. People whose claim another match holds are returned, not taken (PERSON_CLAIM_CONFLICT, report only).
   */
  adopt(matchId: string, personIds: readonly string[]): string[] {
    const match = this.state.matches[matchId];
    if (!match || match.status === 'ready' || match.status === 'done') return [];
    const persons = { ...this.state.persons };
    const adopted = [...match.personIds];
    const conflicts: string[] = [];
    for (const p of personIds) {
      const held = persons[p]?.matchId;
      if (held === matchId) {
        if (!adopted.includes(p)) adopted.push(p);
        continue;
      }
      if (held) {
        conflicts.push(p);
        continue;
      }
      this.conditions.push({ item: 'person', personId: p, matchId: null });
      persons[p] = { ...persons[p], matchId };
      adopted.push(p);
    }
    this.state = { ...this.state, persons, matches: { ...this.state.matches, [matchId]: { ...match, personIds: adopted } } };
    return conflicts;
  }

  private stamp(personIds: readonly string[], matchId: string): void {
    const persons = { ...this.state.persons };
    // Keeps the claim: a person stamped for an unplaced match may hold another match's call or court.
    for (const p of personIds) persons[p] = { ...persons[p], lastFinishedAt: this.now, lastMatchId: matchId };
    this.state = { ...this.state, persons };
  }

  /** A walkover or BYE is not played: the people keep their previous finish. */
  private restoreFinish(personIds: readonly string[], before: Record<string, PersonLive>): void {
    const persons = { ...this.state.persons };
    for (const p of personIds) {
      const prev = before[p] ?? {};
      persons[p] = { ...(prev.lastFinishedAt !== undefined ? { lastFinishedAt: prev.lastFinishedAt } : {}), ...(prev.lastMatchId ? { lastMatchId: prev.lastMatchId } : {}) };
    }
    this.state = { ...this.state, persons };
  }

  /** What would block putting a waiting match on a free court now (the board), without changing the floor. */
  preview(matchId: string): AssignmentBlocker[] {
    const ms = this.records.get(matchId);
    if (!ms?.participant1Id || !ms.participant2Id) return [{ code: 'PARTICIPANT_MISSING', soft: false, detail: 'Both participants must be known.' }];
    const people = this.resolved.get(matchId) ?? [];
    const match = this.state.matches[matchId];
    if (!match) return [];
    const probe = '__board__';
    const state: FloorState = { ...this.state, courts: { ...this.state.courts, [probe]: { id: probe } }, matches: { ...this.state.matches, [matchId]: { ...match, personIds: people } } };
    const result = assignToCourt(state, { matchId, courtId: probe, now: this.now }, this.rules);
    return result.ok ? [] : result.conflicts.map((c) => this.toBlocker(c));
  }

  private toBlocker(c: FloorConflict): AssignmentBlocker {
    const code = BLOCKER_CODE[c.code] ?? 'WRONG_STATE';
    const personName = c.personId ? (this.names.get(c.personId) ?? null) : null;
    const realCourt = c.courtId?.startsWith('elsewhere:') ? c.courtId.slice('elsewhere:'.length) : c.courtId;
    const courtName = (realCourt ? this.courts.get(realCourt)?.name : undefined) ?? (c.conflictingMatchId ? this.claimCourtNames.get(c.conflictingMatchId) : undefined) ?? null;
    const who = personName ?? 'A player';
    if (code === 'PLAYER_BUSY' && c.conflictingMatchId && this.hiddenMatches.has(c.conflictingMatchId)) {
      return { code, soft: c.overridable, detail: `${who} is busy in another competition.`, personId: c.personId, personName, courtId: null, courtName: null, conflictingMatchId: null, nextFreeAt: null };
    }
    const where = courtName ?? 'another court';
    // Another holder's window: its name only by the venue-day policy, and when it ends only to organizers (as commands do).
    const holderName = c.holder ? (this.windows?.nameOf(c.holder) ?? UNNAMED_HOLDER) : UNNAMED_HOLDER;
    const foreignFreeAt = c.holder && isOrganizerLevel(this.ctx) ? iso(c.nextFreeAt) : null;
    const details: Record<string, string> = {
      PLAYER_BUSY: `${who} is called or playing on ${where}.`,
      COURT_BUSY: `${where} holds another match.`,
      REST_TIME: `${who} is resting until ${iso(c.nextFreeAt) ?? 'later'}.`,
      NOT_CHECKED_IN: `${who} is not checked in today.`,
      ON_DECK_TAKEN: `${where} already has a match on deck.`,
      WRONG_STATE: 'The match cannot do that from its current state.',
      PERSON_ON_COURT: `${who} is called or on court; undo the call first.`,
      OUTSIDE_WINDOW: c.holder
        ? `${where} is ${holderName === UNNAMED_HOLDER ? 'in use by another event' : `held by ${holderName}`}${foreignFreeAt ? ` until ${foreignFreeAt}` : ''}.`
        : `${where} is outside this tournament's court time now.`,
    };
    return {
      code,
      soft: c.overridable,
      detail: details[code] ?? code,
      personId: c.personId,
      personName,
      courtId: realCourt,
      courtName,
      conflictingMatchId: this.visibleMatchId(c.conflictingMatchId?.startsWith('live:') ? c.conflictingMatchId.slice(5) : c.conflictingMatchId),
      nextFreeAt: code === 'REST_TIME' ? iso(c.nextFreeAt) : code === 'OUTSIDE_WINDOW' ? foreignFreeAt : null,
    };
  }

  /** Null for a match another event holds on a shared venue court (an ON_DECK_TAKEN or COURT_BUSY on its court). */
  private visibleMatchId(matchId: string | null): string | null {
    const t = this.tournament.id;
    const foreign = [...this.courts.values()].some((court) => [court.currentMatch, court.onDeck].some((r) => r?.matchId === matchId && (holderOf(r, court) ?? t) !== t));
    return matchId && foreign ? null : matchId;
  }

  conflictError(conflicts: readonly FloorConflict[]): ApiError {
    return blockerError(conflicts.map((c) => this.toBlocker(c)));
  }

  /** Overridden blockers in the API shape (CourtAssignmentResult, CourtCallResult, audit). */
  overriddenBlockers(): AssignmentBlocker[] {
    return this.overridden.map((c) => this.toBlocker(c));
  }

  /** The floor fields of the final state applied to a record the caller prepared (status only for open matches). */
  recordOf(base: MatchStateRecord, now: string): MatchStateRecord {
    const fin = this.state.matches[base.apiMatchId];
    if (!fin) return base;
    const { courtId: _c, calledCourtId: _cc, personIds: _p, calledAt, queuedAt: _q, floorOverride: _o, ...rest } = base;
    const open = base.status === 'scheduled' || base.status === 'ready';
    const held = fin.personIds.length > 0 && fin.status !== 'ready' && fin.status !== 'done';
    const people = {
      ...(fin.personIds.length > 0 ? { personIds: [...fin.personIds] } : {}),
      ...(held && fin.override ? { floorOverride: { reason: fin.override.reason, lifted: [...fin.override.lifted] } } : {}),
    };
    switch (fin.status) {
      case 'called':
        return { ...rest, status: 'scheduled', calledCourtId: fin.courtId as string, calledAt: now, ...people };
      case 'on_court':
        return { ...rest, status: open ? 'ready' : base.status, courtId: fin.courtId as string, ...(calledAt ? { calledAt } : {}), ...people };
      case 'in_progress':
        return { ...rest, status: 'in_progress', ...(fin.courtId ? { courtId: fin.courtId } : {}), ...(calledAt ? { calledAt } : {}), ...people };
      case 'ready':
        return refreshQueue({ ...rest, status: open ? 'scheduled' : base.status }, now);
      case 'done':
        return refreshQueue({ ...rest }, now);
    }
  }

  /** Loaded matches (other than `skip`) whose floor state the commands changed: the caller or `write` must persist them. */
  private changedMatches(skip: ReadonlySet<string>): MatchStateRecord[] {
    return [...this.records.values()].filter((ms) => {
      if (skip.has(ms.apiMatchId)) return false;
      const a = this.initial.matches[ms.apiMatchId];
      const b = this.state.matches[ms.apiMatchId];
      return Boolean(a && b) && (a.status !== b.status || a.courtId !== b.courtId);
    });
  }

  /** Stages changed matches of the session's scope (on-deck promotion on completion) so the session writes them. */
  stage(session: BracketSession, skip: ReadonlySet<string>, now: string): Set<string> {
    const staged = new Set<string>();
    for (const ms of this.changedMatches(skip)) {
      if (ms.scope !== session.scope) continue;
      const current = session.matchState(ms.bracketMatchId);
      if (!current) continue;
      session.setMatchState(this.recordOf(current, now));
      staged.add(ms.apiMatchId);
    }
    return staged;
  }

  /**
   * Adds the floor writes: every changed court and person claim once, ConditionChecks for the ones the decision rests
   * on without changing, today's attendance when it gates, and the changed matches not in `skip` (version
   * conditioned, no mapped error: a lost race retries on fresh state).
   */
  write(tx: Transaction, skip: ReadonlySet<string>): void {
    const now = this.ctx.now.toISOString();
    const conditions = firstPerItem(this.conditions);
    const t = this.tournament.id;

    const courtIds = new Set([...Object.keys(this.state.courts), ...Object.keys(this.initial.courts)]);
    for (const courtId of courtIds) {
      const record = this.courts.get(courtId);
      if (!record) continue;
      const a = this.initial.courts[courtId] ?? { id: courtId };
      const b = this.state.courts[courtId] ?? { id: courtId };
      const cond = conditions.get(`court#${courtId}`) as Extract<FloorCondition, { item: 'court' }> | undefined;
      const changed = a.current !== b.current || a.onDeck !== b.onDeck;
      if (!changed && !cond) continue;
      const e = new Expr();
      const clauses = ['attribute_exists(PK)'];
      const current = cond ? cond.current : changed ? (a.current ?? null) : undefined;
      const onDeck = cond ? cond.onDeck : changed ? (a.onDeck ?? null) : undefined;
      if (current !== undefined) clauses.push(current === null ? 'attribute_not_exists(currentMatch)' : `currentMatch.matchId = ${e.value(current)}`);
      if (onDeck !== undefined) clauses.push(onDeck === null ? 'attribute_not_exists(onDeck)' : `onDeck.matchId = ${e.value(onDeck)}`);
      if (!changed) {
        tx.conditionCheck(keys.court(this.venueId, courtId), { condition: clauses.join(' AND '), names: e.names, values: e.values });
        continue;
      }
      const sets = [`updatedAt = ${e.value(now)}`];
      const removes: string[] = [];
      // Nothing is placed or called onto a court in maintenance (S4 for the on-deck field).
      if ((a.current !== b.current && b.current) || (a.onDeck !== b.onDeck && b.onDeck)) clauses.push(`${e.name('status')} <> ${e.value('maintenance')}`);
      if (a.current !== b.current) {
        if (b.current) {
          sets.push(`currentMatch = ${e.value(this.ref(b.current))}`, `${e.name('status')} = ${e.value('in_use')}`);
        } else {
          removes.push('currentMatch');
          if (record.status !== 'maintenance') sets.push(`${e.name('status')} = ${e.value('available')}`);
        }
      }
      if (a.onDeck !== b.onDeck) {
        if (b.onDeck) sets.push(`onDeck = ${e.value({ ...this.ref(b.onDeck), calledAt: now })}`);
        else removes.push('onDeck');
      }
      const update = `SET ${sets.join(', ')}${removes.length > 0 ? ` REMOVE ${removes.join(', ')}` : ''} ADD ${e.name('ver')} ${e.value(1)}`;
      tx.update(keys.court(this.venueId, courtId), update, { condition: clauses.join(' AND '), names: e.names, values: e.values });
    }

    const personIds = new Set([...Object.keys(this.state.persons), ...Object.keys(this.initial.persons)]);
    for (const c of conditions.values()) if (c.item === 'person') personIds.add(c.personId);
    for (const personId of personIds) {
      const a = this.initial.persons[personId] ?? {};
      const b = this.state.persons[personId] ?? {};
      const cond = conditions.get(`person#${personId}`) as Extract<FloorCondition, { item: 'person' }> | undefined;
      const claimCourtMoved = Boolean(b.matchId && a.matchId === b.matchId && this.initial.matches[b.matchId]?.courtId !== this.state.matches[b.matchId]?.courtId);
      const changed = a.matchId !== b.matchId || a.lastFinishedAt !== b.lastFinishedAt || a.lastMatchId !== b.lastMatchId || claimCourtMoved;
      if (!changed && !cond) continue;
      const e = new Expr();
      // With no rest rule there is nothing to wait for (and no clock skew between writers to trip over).
      const condition = personConditionParts(cond ? cond.matchId : (a.matchId ?? null), this.rules.restMinutes > 0 ? cond?.finishedBy : undefined, e);
      const key = keys.personClaim(this.claimPk, personId);
      if (!changed) {
        tx.conditionCheck(key, { condition, names: e.names, values: e.values });
        continue;
      }
      const sets = [`personId = ${e.value(personId)}`, `updatedAt = ${e.value(now)}`, `#type = ${e.value('PersonClaim')}`];
      e.names['#type'] = 'type';
      const removes: string[] = [];
      if (a.matchId !== b.matchId || claimCourtMoved) {
        if (b.matchId) {
          const ms = this.records.get(b.matchId);
          const courtId = this.state.matches[b.matchId]?.courtId;
          const courtName = courtId ? this.courts.get(courtId)?.name : undefined;
          sets.push(`matchId = ${e.value(b.matchId)}`, `tournamentId = ${e.value(t)}`, `claimedAt = ${e.value(now)}`);
          if (ms) {
            sets.push(`#scope = ${e.value(ms.scope)}`, `bracketMatchId = ${e.value(ms.bracketMatchId)}`);
            e.names['#scope'] = 'scope';
          }
          if (courtId) sets.push(`courtId = ${e.value(courtId)}`);
          else removes.push('courtId');
          if (courtName) sets.push(`courtName = ${e.value(courtName)}`);
          else removes.push('courtName');
        } else {
          removes.push('matchId', 'tournamentId', '#scope', 'bracketMatchId', 'courtId', 'courtName', 'claimedAt');
          e.names['#scope'] = 'scope';
        }
      }
      if (b.lastFinishedAt !== undefined && (a.lastFinishedAt !== b.lastFinishedAt || a.lastMatchId !== b.lastMatchId)) {
        sets.push(`lastFinishedAt = ${e.value(b.lastFinishedAt)}`);
        if (b.lastMatchId) sets.push(`lastMatchId = ${e.value(b.lastMatchId)}`);
      }
      const update = `SET ${sets.join(', ')}${removes.length > 0 ? ` REMOVE ${removes.join(', ')}` : ''}`;
      tx.update(key, update, { condition, names: e.names, values: e.values });
    }

    // An unlock or close since the read retries; the retry's guard read then names why (SESSION_CLOSED, LINEUP_NOT_LOCKED).
    for (const sessionId of this.sessions) {
      tx.conditionCheck(keys.leagueSession(t, sessionId), { condition: '#state = :locked', names: { '#state': 'state' }, values: { ':locked': 'locked' } });
    }

    // The windows the decision read are unchanged: a booking or release since then retries on fresh windows.
    const window = conditions.get('window');
    if (window?.item === 'window' && this.windows) {
      tx.conditionCheck(keys.ledger(this.venueId, this.windows.day), {
        condition: window.version === 0 ? 'attribute_not_exists(#wv) OR #wv = :wv' : '#wv = :wv',
        names: { '#wv': 'windowsVer' },
        values: { ':wv': window.version },
      });
    }

    if (this.enforceAttendance) {
      for (const c of conditions.values()) {
        if (c.item !== 'attendance') continue;
        const e = new Expr();
        tx.conditionCheck(keys.attendance(t, this.day, c.personId), { condition: attendanceConditionParts(c, e), names: e.names, values: e.values });
      }
    }

    for (const ms of this.changedMatches(skip)) {
      const next = { ...this.recordOf(ms, now), ver: ms.ver + 1, updatedAt: now };
      writeMatchState(tx, ms, next, andNotBulkLeased({ condition: '#ver = :expectedVer', names: { '#ver': 'ver' }, values: { ':expectedVer': ms.ver } }, now));
    }
  }

  private ref(matchId: string): CourtCurrentMatch {
    const ms = this.records.get(matchId);
    if (!ms) throw new Error(`floor: match ${matchId} was not loaded`);
    // The holder lets the other tournaments at a shared venue show the court as held (spec 03), not read the match.
    // tournamentId is required: holderOf reads a bare ref on an org or shared venue as another event's.
    return { scope: ms.scope, matchId, bracketMatchId: ms.bracketMatchId, tournamentId: this.tournament.id, holderName: this.tournament.name };
  }
}

/** True when a match holds anything on the floor: a court, an on-deck call or person claims. */
export const holdsFloor = (ms: MatchStateRecord): boolean => Boolean(ms.courtId || ms.calledCourtId || (ms.personIds && ms.personIds.length > 0));

/**
 * Frees what `matches` hold (court, on-deck call, person claims) when a bracket write resets, cancels or deletes them,
 * through Floor.release. `matches` are the records as read, before the caller changed them. The floor fields are
 * stripped from the session's records that remain; the returned step adds the court and claim writes to the
 * session's transaction.
 */
export const releaseHeld = async (ctx: RequestContext, tournamentId: string, session: BracketSession, matches: readonly MatchStateRecord[]): Promise<(tx: Transaction) => void> => {
  const held = matches.filter(holdsFloor);
  if (held.length === 0) return () => undefined;
  const floor = await Floor.load(ctx, await loadTournament(ctx, tournamentId), { matches: held });
  for (const ms of held) floor.release(ms.apiMatchId, { promote: false });
  const now = ctx.now.toISOString();
  for (const ms of held) {
    const current = session.matchState(ms.bracketMatchId);
    if (current && current.apiMatchId === ms.apiMatchId) session.setMatchState(floor.recordOf(current, now));
  }
  const skip = new Set(held.map((ms) => ms.apiMatchId));
  return (tx) => floor.write(tx, skip);
};

export const blockerError = (blockers: readonly AssignmentBlocker[]): ApiError =>
  new ApiError(409, blockers[0].code, {
    detail: blockers.map((b) => b.detail ?? b.code).join(' '),
    errors: blockers.map((b) => ({ pointer: '/courtId', code: b.code, detail: b.detail })),
    extensions: { blockers },
  });

/**
 * Runs a floor command, re-reading and deciding again when a lost race cancelled its transaction (another desk
 * claimed the person or the court first); the domain then answers with the blocker. Gives up with 409.
 */
export const withFloorRetry = async <T>(work: () => Promise<T>): Promise<T> => {
  try {
    return await withScopeRetry(work, 6);
  } catch (err) {
    if (err instanceof TransactionConflictError) throw errors.conflict('FLOOR_CHANGED', 'The floor changed concurrently; reload and retry.');
    throw err;
  }
};

/** The person claim items of `personIds` (repair and attendance read them). */
export const loadClaims = async (ctx: RequestContext, tournament: TournamentRecord, personIds: readonly string[]): Promise<Map<string, PersonClaimItem>> => {
  const pk = claimPartition(tournament);
  const unique = [...new Set(personIds)];
  if (unique.length === 0) return new Map();
  const items = await ctx.deps.table.batchGet(unique.map((p) => keys.personClaim(pk, p)), { consistent: true });
  return new Map(items.map((item) => withoutKeys(item) as unknown as PersonClaimItem).map((c) => [c.personId, c]));
};

export const claimKey = (tournament: TournamentRecord, personId: string): TableKey => keys.personClaim(claimPartition(tournament), personId);

/** Frees a person claim under the condition that it still names `matchId` (the stale claim repair, R5). */
export const clearClaim = (tx: Transaction, tournament: TournamentRecord, personId: string, matchId: string, now: string): void => {
  tx.update(claimKey(tournament, personId), 'SET updatedAt = :now REMOVE matchId, tournamentId, #scope, bracketMatchId, courtId, courtName, claimedAt', {
    condition: 'matchId = :m',
    names: { '#scope': 'scope' },
    values: { ':m': matchId, ':now': now },
  });
};

export type { Item };

/**
 * Refuses to change the players of an entry while one of its matches holds the floor (M3): the claims would name the
 * old people. Undo the call, release the court or finish the match first.
 */
export const assertEntryOffFloor = async (ctx: RequestContext, tournament: TournamentRecord, registrationId: string): Promise<void> => {
  const people = (await personsOfRegistrations(ctx, tournament.id, [registrationId])).get(registrationId) ?? [];
  const claims = [...(await loadClaims(ctx, tournament, people.map((p) => p.personId))).values()].filter((c) => c.matchId && c.tournamentId === tournament.id && c.scope && c.bracketMatchId);
  if (claims.length === 0) return;
  const items = await ctx.deps.table.batchGet(claims.map((c) => bracketKeys.matchState(tournament.id, c.scope as string, c.bracketMatchId as string)), { consistent: true });
  const held = items.map(fromMatchStateItem).find((ms) => !isFinal(ms.status) && (ms.participant1Id === registrationId || ms.participant2Id === registrationId));
  if (held) throw errors.conflict('ENTRY_ON_FLOOR', `The entry's match ${held.round}.${held.matchNumber} is called or on court; undo the call or finish the match before changing its players.`);
};
