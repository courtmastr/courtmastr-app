// Venue-day ledger (competition core, slice 1): every planned slot of one venue on one day, under one version.
// Shape from the persistence spike: one item per venue-day, `version`, and a slot per match with court, start, end,
// flags, category and person ids. Generate, regenerate one category, manual move, lock and publish are all one
// operation with different change sets: validate the whole change against the day, then return the next ledger with
// version + 1, or every conflict. Storage (the conditional write on `version`) is the slice 3 handler's job.
import {
  checkScheduleAssignmentMovable,
  intervalsOverlap,
  type CourtWindow,
  validatePlacement,
  type ExistingSchedulePlacement,
  type Placement,
  type PlacementConflict,
  type PlacementOverride,
  type PlacementRules,
  type ScheduleInterval,
} from './placement';

export interface LedgerSlot {
  courtId: string;
  /** Minutes from the venue day's start. */
  start: number;
  end: number;
  /** '' draft, 'L' locked, 'P' published, 'LP' both. Locked or published slots never move. */
  flags: string;
  categoryId: string;
  personIds: string[];
  /** The competition token owning the slot (`t:<id>`, `l:<id>`, `x:<slug>`, spec 03 section 4.1). No rule reads it. */
  owner?: string;
}

export interface VenueDayLedger {
  venueId: string;
  day: string;
  /** 0 until the first write creates the item. */
  version: number;
  slots: Record<string, LedgerSlot>;
  /** Court windows of every competition at the venue that day: their only home. */
  windows: CourtWindow[];
  /** Bumped (with `version`) by every window booking; the floor's `window` condition compares it. */
  windowsVersion: number;
}

/** Windows come from the ledger itself, never from the caller. */
export interface LedgerContext extends Omit<PlacementRules, 'windows'> {
  /** Matches that are called, on court or playing: their slots are fixed like locked ones. */
  liveMatchIds?: readonly string[];
}

export interface LedgerConflict extends PlacementConflict {
  /** The slot being placed or moved. */
  matchId: string;
}

export type LedgerResult =
  | { ok: true; ledger: VenueDayLedger; changed: string[]; overridden: LedgerConflict[] }
  | { ok: false; conflicts: LedgerConflict[] };

export type SlotTime = Pick<LedgerSlot, 'courtId' | 'start' | 'end'>;

export const createLedger = (venueId: string, day: string): VenueDayLedger => ({ venueId, day, version: 0, slots: {}, windows: [], windowsVersion: 0 });

const isFixedFlag = (flags: string): boolean => flags.includes('L') || flags.includes('P');
const samePlace = (a: SlotTime, b: SlotTime): boolean => a.courtId === b.courtId && a.start === b.start && a.end === b.end;
const toPlacement = (matchId: string, slot: LedgerSlot): Placement => ({ matchId, ...slot });

/**
 * The core: apply a change set (slot or null to remove) to the day. A slot whose time or court changes is checked
 * against every other slot of the day after the change, and so is a slot whose people change. Locked, published and live
 * slots cannot move or be removed; a flag-only change (lock, publish) is always allowed.
 */
export function applyLedgerChanges(
  ledger: VenueDayLedger,
  changes: Record<string, LedgerSlot | null>,
  ctx: LedgerContext,
  override?: PlacementOverride,
): LedgerResult {
  const live = new Set(ctx.liveMatchIds ?? []);
  const next: Record<string, LedgerSlot> = { ...ledger.slots };
  for (const [id, slot] of Object.entries(changes)) {
    if (slot) next[id] = slot;
    else delete next[id];
  }
  const all = Object.entries(next).map(([id, slot]) => toPlacement(id, slot));
  const conflicts: LedgerConflict[] = [];
  const overridden: LedgerConflict[] = [];
  const seen = new Set<string>();
  for (const [id, slot] of Object.entries(changes)) {
    const prev = ledger.slots[id];
    const moved = !prev || !slot || !samePlace(prev, slot);
    // A placeholder match receiving its players (or a correction changing them) is checked too.
    const peopleChanged = Boolean(prev && slot && [...prev.personIds].sort().join() !== [...slot.personIds].sort().join());
    if (!moved && !peopleChanged) continue;
    // Only a change of place is a move: a locked or live slot may still receive its players.
    const movable =
      moved && prev && (isFixedFlag(prev.flags) || live.has(id))
        ? checkScheduleAssignmentMovable(
            { assignmentId: id, matchId: id, isLocked: prev.flags.includes('L'), publicState: prev.flags.includes('P') ? 'published' : 'draft' },
            { matchId: id, status: live.has(id) ? 'in_progress' : 'scheduled' },
          )
        : null;
    const decision = slot
      ? validatePlacement(toPlacement(id, slot), all, { ...ctx, windows: ledger.windows }, override, movable)
      : movable
        ? { ok: false as const, conflicts: [movable] }
        : { ok: true as const, overridden: [] };
    const found = decision.ok ? decision.overridden : decision.conflicts;
    for (const conflict of found) {
      // Two changed slots that collide report the same pair twice; keep one.
      const key = [conflict.code, [id, conflict.conflictingMatchId ?? ''].sort().join('/'), conflict.personId ?? ''].join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      (decision.ok ? overridden : conflicts).push({ ...conflict, matchId: id });
    }
  }
  if (conflicts.length > 0) return { ok: false, conflicts };
  return { ok: true, ledger: { ...ledger, version: ledger.version + 1, slots: next }, changed: Object.keys(changes), overridden };
}

/**
 * Generate or regenerate whole categories: their draft slots are replaced by `planned` (a draft not in the plan is
 * removed, so it shows as unscheduled). Locked, published and live slots of those categories stay where they are, even
 * when the plan includes them, so the caller may pass the whole category to the planner.
 */
export function replanCategories(
  ledger: VenueDayLedger,
  categoryIds: readonly string[],
  planned: Record<string, Omit<LedgerSlot, 'flags'>>,
  ctx: LedgerContext,
): LedgerResult {
  const live = new Set(ctx.liveMatchIds ?? []);
  const changes: Record<string, LedgerSlot | null> = {};
  for (const [id, slot] of Object.entries(ledger.slots)) {
    if (categoryIds.includes(slot.categoryId) && !isFixedFlag(slot.flags) && !live.has(id) && !(id in planned)) changes[id] = null;
  }
  for (const [id, slot] of Object.entries(planned)) {
    const prev = ledger.slots[id];
    // Fixed and live slots are obstacles, not candidates: they keep their place whatever the plan says.
    if (prev && (isFixedFlag(prev.flags) || live.has(id))) continue;
    changes[id] = { ...slot, flags: prev?.flags ?? '' };
  }
  return applyLedgerChanges(ledger, changes, ctx);
}

/** A manual move. An organizer override with a reason lifts rest conflicts only. */
export function moveSlot(
  ledger: VenueDayLedger,
  matchId: string,
  to: SlotTime,
  ctx: LedgerContext,
  override?: PlacementOverride,
): LedgerResult {
  const slot = ledger.slots[matchId];
  if (!slot) return { ok: false, conflicts: [{ code: 'MATCH_NOT_PLAYABLE', matchId, conflictingMatchId: null, courtId: null, personId: null, nextFreeAt: null, overridable: false }] };
  return applyLedgerChanges(ledger, { [matchId]: { ...slot, ...to } }, ctx, override);
}

/**
 * Place an unscheduled match as a draft slot, or move a slot that exists (its flags and people stay; `to.personIds`
 * and `to.categoryId` only seed a new slot).
 */
export function placeSlot(
  ledger: VenueDayLedger,
  matchId: string,
  to: Omit<LedgerSlot, 'flags'>,
  ctx: LedgerContext,
  override?: PlacementOverride,
): LedgerResult {
  if (ledger.slots[matchId]) return moveSlot(ledger, matchId, { courtId: to.courtId, start: to.start, end: to.end }, ctx, override);
  return applyLedgerChanges(ledger, { [matchId]: { ...to, flags: '' } }, ctx, override);
}

const withFlag = (ledger: VenueDayLedger, matchIds: readonly string[], flag: 'L' | 'P', on: boolean, ctx: LedgerContext): LedgerResult => {
  const changes: Record<string, LedgerSlot> = {};
  for (const id of matchIds) {
    const slot = ledger.slots[id];
    if (!slot) continue;
    const flags = new Set(slot.flags);
    if (on) flags.add(flag);
    else flags.delete(flag);
    const next = [...flags].sort().join('');
    if (next !== slot.flags) changes[id] = { ...slot, flags: next };
  }
  // Nothing to change: same version, so the caller skips the write and a concurrent If-Match edit is not refused.
  if (Object.keys(changes).length === 0) return { ok: true, ledger, changed: [], overridden: [] };
  return applyLedgerChanges(ledger, changes, ctx);
};

const ofCategory = (ledger: VenueDayLedger, categoryId: string): string[] => Object.keys(ledger.slots).filter((id) => ledger.slots[id].categoryId === categoryId);

export const lockSlots = (ledger: VenueDayLedger, matchIds: readonly string[], ctx: LedgerContext): LedgerResult => withFlag(ledger, matchIds, 'L', true, ctx);

export const unlockSlots = (ledger: VenueDayLedger, matchIds: readonly string[], ctx: LedgerContext): LedgerResult => withFlag(ledger, matchIds, 'L', false, ctx);

export const publishCategory = (ledger: VenueDayLedger, categoryId: string, ctx: LedgerContext): LedgerResult => withFlag(ledger, ofCategory(ledger, categoryId), 'P', true, ctx);

/** Clears the publish flag; the public page keeps its published copy until the next publish. */
export const unpublishCategory = (ledger: VenueDayLedger, categoryId: string, ctx: LedgerContext): LedgerResult => withFlag(ledger, ofCategory(ledger, categoryId), 'P', false, ctx);

/**
 * Court windows of different competitions never overlap on one court (adjacent is fine), and a window never covers
 * another competition's planned slot. A refusal names the competition that holds the court and until when. A slot with
 * no owner (older test ledgers) belongs to no competition and does not block.
 */
export function bookCourtWindow(
  ledger: VenueDayLedger,
  window: CourtWindow,
): { ok: true; ledger: VenueDayLedger } | { ok: false; code: 'COURT_WINDOW_CONFLICT'; holder: string; courtId: string; until: number } {
  const clash = ledger.windows.find((w) => w.courtId === window.courtId && w.holder !== window.holder && intervalsOverlap(window.start, window.end, w.start, w.end));
  if (clash) return { ok: false, code: 'COURT_WINDOW_CONFLICT', holder: clash.holder, courtId: clash.courtId, until: clash.end };
  const planned = Object.values(ledger.slots).find(
    (s) => s.courtId === window.courtId && s.owner !== undefined && s.owner !== window.holder && intervalsOverlap(window.start, window.end, s.start, s.end),
  );
  if (planned?.owner) return { ok: false, code: 'COURT_WINDOW_CONFLICT', holder: planned.owner, courtId: planned.courtId, until: planned.end };
  return { ok: true, ledger: { ...ledger, version: ledger.version + 1, windows: [...ledger.windows, window], windowsVersion: ledger.windowsVersion + 1 } };
}

/**
 * Release a window by id. Refused while any of the holder's slots (`ownMatchIds`) sits on that court inside it.
 * The caller checks that the window's holder is the caller's competition: this function does not know who is asking.
 */
export function releaseCourtWindow(
  ledger: VenueDayLedger,
  windowId: string,
  ownMatchIds: readonly string[],
): { ok: true; ledger: VenueDayLedger } | { ok: false; code: 'WINDOW_NOT_FOUND' } | { ok: false; code: 'OUTSIDE_WINDOW'; matchIds: string[] } {
  const window = ledger.windows.find((w) => w.id === windowId);
  if (!window) return { ok: false, code: 'WINDOW_NOT_FOUND' };
  const inside = ownMatchIds.filter((id) => {
    const s = ledger.slots[id];
    return s && s.courtId === window.courtId && intervalsOverlap(s.start, s.end, window.start, window.end);
  });
  if (inside.length > 0) return { ok: false, code: 'OUTSIDE_WINDOW', matchIds: inside };
  return { ok: true, ledger: { ...ledger, version: ledger.version + 1, windows: ledger.windows.filter((w) => w !== window), windowsVersion: ledger.windowsVersion + 1 } };
}

export interface PlanConflict {
  matchId: string;
  personId: string;
  conflictingMatchId: string;
  courtId: string;
}

/**
 * People filled in after planning (a result decided them) can land in two overlapping slots. The ledger is not
 * rewritten; reads report it per match. `currentPersonIdsByMatch` overrides a slot's stored people.
 */
export function planConflictsOf(ledger: VenueDayLedger, currentPersonIdsByMatch: Record<string, readonly string[]>): PlanConflict[] {
  const entries = Object.entries(ledger.slots).map(([id, s]) => ({ id, s, people: currentPersonIdsByMatch[id] ?? s.personIds }));
  const found: PlanConflict[] = [];
  for (const a of entries) {
    for (const b of entries) {
      if (a.id === b.id || !intervalsOverlap(a.s.start, a.s.end, b.s.start, b.s.end)) continue;
      for (const personId of a.people) if (b.people.includes(personId)) found.push({ matchId: a.id, personId, conflictingMatchId: b.id, courtId: b.s.courtId });
    }
  }
  return found;
}

// ---- Bridges to the planner, which works in Dates ----

/** Every slot outside `categoryIds`, plus the fixed slots inside them, as the planner's fixed obstacles. */
export function plannerObstacles(
  ledger: VenueDayLedger,
  categoryIds: readonly string[],
  dayStart: Date,
  liveMatchIds: readonly string[] = [],
): ExistingSchedulePlacement[] {
  const at = (minutes: number): Date => new Date(dayStart.getTime() + minutes * 60_000);
  return Object.entries(ledger.slots)
    .filter(([id, s]) => !categoryIds.includes(s.categoryId) || isFixedFlag(s.flags) || liveMatchIds.includes(id))
    .map(([id, s]) => ({ matchId: id, courtId: s.courtId, participantIds: s.personIds, plannedStartAt: at(s.start), plannedEndAt: at(s.end) }));
}

/**
 * The planner's court windows for one competition, in minutes clipped to [from, until]: a court with windows that day
 * is usable only inside the competition's own windows; a court with none is free. Every court gets an entry, so the
 * clip applies to free courts too.
 */
export function plannerCourtWindows(
  ledger: VenueDayLedger,
  courtIds: readonly string[],
  competitionId: string,
  dayStart: Date,
  from: number,
  until: number,
): Record<string, ScheduleInterval[]> {
  const at = (minutes: number): Date => new Date(dayStart.getTime() + minutes * 60_000);
  return Object.fromEntries(
    courtIds.map((courtId) => {
      const onCourt = ledger.windows.filter((w) => w.courtId === courtId);
      const usable = onCourt.length === 0 ? [{ start: from, end: until }] : onCourt.filter((w) => w.holder === competitionId);
      const clipped = usable.map((w) => ({ start: Math.max(w.start, from), end: Math.min(w.end, until) })).filter((w) => w.end > w.start);
      return [courtId, clipped.map((w) => ({ start: at(w.start), end: at(w.end) }))];
    }),
  );
}

/** Planner assignments as ledger slots (people come from the caller's matches). */
export function slotsFromPlan(
  assignments: readonly { matchId: string; categoryId: string; courtId: string; plannedStartAt: string; plannedEndAt: string }[],
  personIdsByMatch: Record<string, string[]>,
  dayStart: Date,
  owner?: string,
): Record<string, Omit<LedgerSlot, 'flags'>> {
  const minutes = (iso: string): number => Math.round((new Date(iso).getTime() - dayStart.getTime()) / 60_000);
  return Object.fromEntries(
    assignments.map((a) => [a.matchId, { courtId: a.courtId, start: minutes(a.plannedStartAt), end: minutes(a.plannedEndAt), categoryId: a.categoryId, personIds: personIdsByMatch[a.matchId] ?? [], ...(owner ? { owner } : {}) }]),
  );
}

// ---- Stored shape and size ----

/** The stored slot value: court|start|end|flags|category|person,person|owner (owner omitted when absent). */
export const encodeLedgerSlot = (s: LedgerSlot): string => {
  // A separator inside a field would shift every field after it on decode.
  const bad = [s.courtId, s.flags, s.categoryId, s.owner ?? '', ...s.personIds].find((f) => /[|,]/.test(f));
  if (bad !== undefined) throw new Error(`ledger slot field holds a separator: ${bad}`);
  return `${s.courtId}|${s.start}|${s.end}|${s.flags}|${s.categoryId}|${s.personIds.join(',')}${s.owner ? `|${s.owner}` : ''}`;
};

export function decodeLedgerSlot(value: string): LedgerSlot {
  const [courtId, start, end, flags, categoryId, people, owner] = value.split('|');
  return { courtId, start: Number(start), end: Number(end), flags, categoryId, personIds: people ? people.split(',') : [], ...(owner ? { owner } : {}) };
}

/**
 * Approximate DynamoDB item size in bytes: attribute names plus values, one byte per map entry, and the key and
 * header attributes. The item limit is 400 KB; the spike measured 58 write units (about 58 KB) for 400 slots.
 */
export function estimateLedgerBytes(ledger: VenueDayLedger): number {
  const header = `PK${ledger.venueId}SK${ledger.day}version${ledger.version}slots`.length + 40;
  return Object.entries(ledger.slots).reduce((sum, [id, slot]) => sum + id.length + encodeLedgerSlot(slot).length + 1, header);
}
