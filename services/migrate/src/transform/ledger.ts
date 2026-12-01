// Calendar transform (spec 07 7a, decisions 4 and 5): each migrated match with a planned start and a court becomes a
// slot of its venue day's ledger (VENUE#<t> / LEDGER#<day>, owner t:<tournamentId>), with its people and the locked
// and published flags it had. No windows are written, so the courts stay unmanaged, as before. The MatchState gets the
// plan claim and plan copy of ledger version 1, so reconcilePlanCopies has nothing to do.
// History is not judged: rule breaks on a day before the run day are counted by code. On the run day or later the
// domain rules run and every break is listed by match id; the validator blocks on those (the calendar would refuse
// the next edit of that day).
import { encodeLedgerSlot, findPlacementConflicts, slotsFromPlan, type LedgerSlot, type PlacementConflictCode, type VenueDayLedger } from '@courtmastr/domain';
import {
  bracketKeys,
  claimValue,
  dayOfInstant,
  durationMinutes,
  keys,
  ledgerItem,
  MAX_LEDGER_SLOTS,
  planFields,
  PLAN_CLAIM_ATTRIBUTE,
  restMinutes,
  tournamentToken,
  venueDayStart,
  type MatchStateRecord,
} from '@courtmastr/services-api';
import type { TransformState } from './common';

/** The version every migrated ledger day starts at: one write, by the migration. */
export const MIGRATED_LEDGER_VERSION = 1;

/**
 * A plan that could not become a slot: it names no court (legacy saveTimedSchedule wrote time-only plans), its court is
 * not a court of the tournament, it does not fit one venue day, a field holds a separator, the day is full, or the
 * tournament's time zone is not a valid IANA zone.
 */
export type SkipCode = 'COURT_UNSET' | 'COURT_MISSING' | 'OUTSIDE_VENUE_DAY' | 'BAD_SLOT_FIELD' | 'VENUE_DAY_FULL' | 'BAD_TIME_ZONE';
export type BreakCode = PlacementConflictCode | SkipCode;

export interface CalendarBreak {
  readonly matchId: string;
  readonly code: BreakCode;
  readonly conflictingMatchId?: string;
}

export interface CalendarSection {
  /** `<tournamentId>|<day>` -> slots written. */
  slotsPerVenueDay: Record<string, number>;
  /** Every planned match is either a written slot or a skip: plannedIn = slots + skipped, over all tournaments. */
  reconcile: { plannedIn: number; slots: number; skipped: number };
  /** Skips on days before the run day: their plan copy and published time stay as migrated (history), with no slot. */
  pastUnslotted: number;
  breaks: {
    /** Days before the run day: counted by code only. */
    past: Partial<Record<BreakCode, number>>;
    /** The run day and later: blocking, listed by match id. */
    future: CalendarBreak[];
  };
}

export const calendarSection = (state: TransformState): CalendarSection =>
  state.section<CalendarSection>('calendar', () => ({ slotsPerVenueDay: {}, reconcile: { plannedIn: 0, slots: 0, skipped: 0 }, pastUnslotted: 0, breaks: { past: {}, future: [] } }));

const validTimeZone = (timeZone: string): boolean => {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone });
    return true;
  } catch {
    return false;
  }
};

const MINUTE_MS = 60_000;

/** The court a legacy match was planned on: the planned court, else the court it was assigned. */
const plannedCourt = (ms: MatchStateRecord): string | undefined => ms.plannedCourtId ?? ms.courtId ?? undefined;

export interface LedgerInput {
  readonly tournamentId: string;
  readonly timeZone: string;
  readonly settings: Record<string, unknown> | undefined;
  readonly matchStates: readonly MatchStateRecord[];
  readonly personsOf: (registrationId: string) => readonly string[];
  readonly createdAt: string;
}

export const transformLedger = (input: LedgerInput, state: TransformState): void => {
  const { tournamentId: t, timeZone } = input;
  const section = calendarSection(state);
  const planned = input.matchStates.filter((ms) => Boolean(ms.plannedStartAt));
  section.reconcile.plannedIn += planned.length;
  if (!validTimeZone(timeZone)) {
    // No venue day can be computed: every plan is listed (blocking), since its day is unknown.
    for (const ms of planned) section.breaks.future.push({ matchId: ms.apiMatchId, code: 'BAD_TIME_ZONE' });
    section.reconcile.skipped += planned.length;
    return;
  }
  const today = dayOfInstant(state.options.runAt, timeZone);
  const record = (day: string, b: CalendarBreak): void => {
    if (day < today) section.breaks.past[b.code] = (section.breaks.past[b.code] ?? 0) + 1;
    else section.breaks.future.push(b);
  };
  const skip = (day: string, matchId: string, code: SkipCode): void => {
    record(day, { matchId, code });
    section.reconcile.skipped += 1;
    if (day < today) section.pastUnslotted += 1;
  };
  /** The match lands unplanned: no plan copy and no published time, so the planner shows it as one to re-plan. */
  const unplan = (ms: MatchStateRecord, day: string): void => {
    const k = bracketKeys.matchState(t, ms.scope, ms.bracketMatchId);
    const item = state.get(k.PK, k.SK);
    if (!item) return;
    for (const field of Object.keys(planFields(undefined, venueDayStart(day, timeZone)))) delete item[field];
  };
  const duration = durationMinutes(input.settings);
  const owner = tournamentToken(t);

  const byDay = new Map<string, { ms: MatchStateRecord; slot: Omit<LedgerSlot, 'flags'>; flags: string }[]>();
  for (const ms of planned) {
    const startAt = ms.plannedStartAt as string;
    const courtId = plannedCourt(ms);
    const day = dayOfInstant(startAt, timeZone);
    if (!courtId) {
      skip(day, ms.apiMatchId, 'COURT_UNSET');
      // Planner ruling (spec 07 decision 5): a future time-only plan is the normal legacy shape. It is reported, not
      // blocking, and the match is migrated unplanned. A past one keeps its copy as history.
      if (day >= today) unplan(ms, day);
      continue;
    }
    if (!state.has(keys.court(t, courtId).PK, keys.court(t, courtId).SK)) {
      skip(day, ms.apiMatchId, 'COURT_MISSING');
      continue;
    }
    const endAt = ms.plannedEndAt && Date.parse(ms.plannedEndAt) > Date.parse(startAt) ? ms.plannedEndAt : new Date(Date.parse(startAt) + duration * MINUTE_MS).toISOString();
    if (dayOfInstant(new Date(Date.parse(endAt) - MINUTE_MS).toISOString(), timeZone) !== day) {
      skip(day, ms.apiMatchId, 'OUTSIDE_VENUE_DAY');
      continue;
    }
    const regs = [ms.participant1Id, ms.participant2Id].filter((r): r is string => Boolean(r));
    const personIds = [...new Set(regs.flatMap((r) => input.personsOf(r)))];
    const [slot] = Object.values(
      slotsFromPlan([{ matchId: ms.apiMatchId, categoryId: ms.categoryId ?? '', courtId, plannedStartAt: startAt, plannedEndAt: endAt }], { [ms.apiMatchId]: personIds }, venueDayStart(day, timeZone), owner),
    );
    // The status decides when it is set: legacy regenerate wrote 'draft' without clearing publishedAt, and a P flag would
    // publish (and freeze) that draft time. Only a plan from before scheduleStatus existed falls back to publishedAt,
    // which is how the legacy web app read it.
    const published = ms.scheduleStatus ? ms.scheduleStatus === 'published' : Boolean(ms.publishedAt);
    const flags = `${ms.lockedTime ? 'L' : ''}${published ? 'P' : ''}`;
    try {
      encodeLedgerSlot({ ...slot, flags });
    } catch {
      skip(day, ms.apiMatchId, 'BAD_SLOT_FIELD');
      continue;
    }
    byDay.set(day, [...(byDay.get(day) ?? []), { ms, slot, flags }]);
  }

  const rest = restMinutes(input.settings);
  for (const [day, entries] of [...byDay].sort(([a], [b]) => a.localeCompare(b))) {
    if (entries.length > MAX_LEDGER_SLOTS) {
      for (const e of entries) skip(day, e.ms.apiMatchId, 'VENUE_DAY_FULL');
      continue;
    }
    // Every pair once: the same rules the calendar applies to a move (court overlap, person overlap, rest).
    const placements = entries.map((e) => ({ matchId: e.ms.apiMatchId, courtId: e.slot.courtId, personIds: e.slot.personIds, start: e.slot.start, end: e.slot.end }));
    placements.forEach((p, i) => {
      for (const c of findPlacementConflicts(p, placements.slice(i + 1), rest)) record(day, { matchId: p.matchId, code: c.code, ...(c.conflictingMatchId ? { conflictingMatchId: c.conflictingMatchId } : {}) });
    });

    const ledger: VenueDayLedger = {
      venueId: t,
      day,
      version: MIGRATED_LEDGER_VERSION,
      slots: Object.fromEntries(entries.map((e) => [e.ms.apiMatchId, { ...e.slot, flags: e.flags }])),
      windows: [],
      windowsVersion: 0,
    };
    state.add(ledgerItem(ledger, {}, input.createdAt), `tournaments/${t}`);
    section.slotsPerVenueDay[`${t}|${day}`] = entries.length;
    section.reconcile.slots += entries.length;

    // The plan copy and claim of ledger version 1 on each MatchState (written by the bracket transform before this).
    const dayStart = venueDayStart(day, timeZone);
    for (const e of entries) {
      const k = bracketKeys.matchState(t, e.ms.scope, e.ms.bracketMatchId);
      const item = state.get(k.PK, k.SK);
      if (!item) continue;
      for (const [field, value] of Object.entries(planFields(ledger.slots[e.ms.apiMatchId], dayStart))) {
        if (value === null) delete item[field];
        else item[field] = value;
      }
      item.planVer = MIGRATED_LEDGER_VERSION;
      item.planDay = day;
      item[PLAN_CLAIM_ATTRIBUTE] = claimValue(day, MIGRATED_LEDGER_VERSION);
    }
  }
};
