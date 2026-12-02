// Venue-day ledger storage (spec 03 section 4, 4.1): one item VENUE#v / LEDGER#<day> is the only authority for planned
// court, time, lock and publish, and for court windows. Commands read it consistently, run a domain function, then
// save it conditioned on the version read, in one transaction with their audit and idempotency items. Plan fields on
// MatchState are a derived copy, written after the commit and repaired by reconcilePlanCopies.
import { createLedger, decodeLedgerSlot, encodeLedgerSlot, type CourtWindow, type LedgerSlot, type VenueDayLedger } from '@courtmastr/domain';
import { bracketKeys } from '../data/bracket/scope';
import { keys } from '../data/keys';
import { isConditionalCheckFailed, type Item, type Table } from '../data/table';
import { TransactionConflictError, type Transaction } from '../data/transaction';
import { errors } from '../http/problem';
import { PLAN_CLAIM_ATTRIBUTE } from '../matches/match-state';
import { resolveMatchRef } from '../matches/support';

/** Who holds a window, for display. The domain sees only the competition token (`holderToken`). */
export interface WindowHolder {
  readonly kind: 'tournament' | 'league' | 'external';
  /** Tournament or league id; for an external holder, its slug. */
  readonly id: string;
  readonly name: string;
}

export interface StoredLedger {
  readonly ledger: VenueDayLedger;
  /** Window id to its display holder. */
  readonly holders: Readonly<Record<string, WindowHolder>>;
  /** False until the first save creates the item (the save is then conditioned on its absence). */
  readonly exists: boolean;
}

const KIND_PREFIX: Record<WindowHolder['kind'], string> = { tournament: 't', league: 'l', external: 'x' };

/** The competition token of a tournament (spec 03 section 4.1): slot owner and window holder in the domain. */
export const tournamentToken = (tournamentId: string): string => `t:${tournamentId}`;
/** A league is a tournament record of kind league: its slots and windows share the `l:` token (spec 05 5a-2). */
export const competitionToken = (competition: { readonly id: string; readonly kind?: string }): string =>
  competition.kind === 'league' ? `l:${competition.id}` : tournamentToken(competition.id);
export const holderToken = (holder: WindowHolder): string => `${KIND_PREFIX[holder.kind]}:${holder.id}`;
/** The competition id of a tournament (`t:`) or league (`l:`) token; null for an external holder or no owner. */
export const competitionOfToken = (token: string | undefined): string | null => (token && /^[tl]:/.test(token) ? token.slice(2) : null);

export const loadLedger = async (table: Table, venueId: string, day: string): Promise<StoredLedger> => {
  const item = await table.get(keys.ledger(venueId, day), { consistent: true });
  return item ? fromLedgerItem(venueId, day, item) : { ledger: createLedger(venueId, day), holders: {}, exists: false };
};

/** Every ledger day of the venue that has an item, in day order. */
export const loadVenueLedgers = async (table: Table, venueId: string): Promise<StoredLedger[]> => {
  const items = await table.queryAll({
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
    ExpressionAttributeValues: { ':pk': keys.venue(venueId).PK, ':prefix': keys.ledgerPrefix },
    ConsistentRead: true,
  });
  return items.map((item) => fromLedgerItem(venueId, String(item.day), item)).sort((a, b) => a.ledger.day.localeCompare(b.ledger.day));
};

const fromLedgerItem = (venueId: string, day: string, item: Item): StoredLedger => {
  const stored = (item.windows as { id: string; courtId: string; holder: WindowHolder; start: number; end: number }[] | undefined) ?? [];
  const windows: CourtWindow[] = stored.map((w) => ({ id: w.id, courtId: w.courtId, holder: holderToken(w.holder), start: Number(w.start), end: Number(w.end) }));
  const slots = Object.fromEntries(Object.entries((item.slots as Record<string, string> | undefined) ?? {}).map(([id, v]) => [id, decodeLedgerSlot(v)]));
  return {
    ledger: { venueId, day, version: Number(item.ver), slots, windows, windowsVersion: Number(item.windowsVer ?? 0) },
    holders: Object.fromEntries(stored.map((w) => [w.id, w.holder])),
    exists: true,
  };
};

/** Per venue day, every holder together (the VenueDay contract's maxItems): keeps the one item well under 400 KB. */
export const MAX_LEDGER_WINDOWS = 500;
export const MAX_LEDGER_SLOTS = 1000;
/** Stored size guard on top of the counts (slots with many people and long ids). */
const MAX_LEDGER_BYTES = 350_000;

/**
 * The plan claim on a MatchState: the venue day whose ledger plans the match, set in the same transaction as that
 * ledger's save (a place) or just before it at the version the save will write (a generate, whose matches do not fit
 * one transaction). It makes "one venue day per match" atomic (two days cannot both claim it) and orders plan copies
 * across days (a copy from a day that no longer holds the claim is refused). Like `bulkLease` it is not part of
 * MatchStateRecord; a bracket session carries it over from the item it loaded (bracket-session.ts stateItem).
 */
export { PLAN_CLAIM_ATTRIBUTE };

/**
 * A claim's value is `<day>@<version>`: the day, and the version of that day's ledger that took it. A claim is never
 * released: once that day's ledger has reached the version without a slot for the match, the claim is stale and another
 * day may replace exactly that value (commands.ts). Values without a version (`<day>`, PR 348) count as version 0.
 */
export const claimValue = (day: string, version: number): string => `${day}@${version}`;

export const parseClaim = (value: unknown): { day: string; version: number } | null => {
  if (typeof value !== 'string' || value.length < 10) return null;
  const [day, version] = value.split('@');
  return { day, version: Number(version ?? 0) || 0 };
};

/** The stored item of a ledger (also the calendar transform's encoder, spec 07 decision 1). */
export const ledgerItem = (ledger: VenueDayLedger, holders: Readonly<Record<string, WindowHolder>>, now: string): Item => ({
  ...keys.ledger(ledger.venueId, ledger.day),
  type: 'Ledger',
  venueId: ledger.venueId,
  day: ledger.day,
  ver: ledger.version,
  windowsVer: ledger.windowsVersion,
  slots: Object.fromEntries(Object.entries(ledger.slots).map(([id, s]) => [id, encodeLedgerSlot(s)])),
  windows: ledger.windows.map((w) => {
    const holder = w.id ? holders[w.id] : undefined;
    if (!w.id || !holder) throw new Error(`ledger window without a stored holder: ${w.id ?? '(no id)'}`);
    return { id: w.id, courtId: w.courtId, holder, start: w.start, end: w.end };
  }),
  updatedAt: now,
});

/**
 * Adds the conditional save of `next` to a command transaction: conditioned on the version read (or on the item not
 * existing yet), so a racing command fails with 409 STALE_WRITE. `holders` must name every window of `next`.
 */
export const saveLedger = (tx: Transaction, read: StoredLedger, next: VenueDayLedger, holders: Readonly<Record<string, WindowHolder>>, now: string): void => {
  if (next.version !== read.ledger.version + 1 || next.venueId !== read.ledger.venueId || next.day !== read.ledger.day) {
    throw new Error(`ledger save out of step: read ${read.ledger.venueId}/${read.ledger.day} v${read.ledger.version}, next ${next.venueId}/${next.day} v${next.version}`);
  }
  const item = ledgerItem(next, holders, now);
  // Shrinking is always allowed, so a day already over a cap can still be cleaned up; bytes are checked whenever the
  // stored item grows (a moved slot or a long name can grow it without adding anything).
  const bytes = (i: Item): number => Buffer.byteLength(JSON.stringify(i), 'utf8');
  const grows = next.windows.length > read.ledger.windows.length || Object.keys(next.slots).length > Object.keys(read.ledger.slots).length;
  const tooMany = grows && (next.windows.length > MAX_LEDGER_WINDOWS || Object.keys(next.slots).length > MAX_LEDGER_SLOTS);
  const tooBig = bytes(item) > MAX_LEDGER_BYTES && bytes(item) > bytes(ledgerItem(read.ledger, read.holders, now));
  if (tooMany || tooBig) {
    throw errors.conflict('VENUE_DAY_FULL', `This venue day holds the most windows (${MAX_LEDGER_WINDOWS}) or matches (${MAX_LEDGER_SLOTS}) it can.`);
  }
  if (read.exists) tx.put(item, { condition: 'ver = :read', values: { ':read': read.ledger.version } }, staleLedger);
  else tx.put(item, { condition: 'attribute_not_exists(PK)' }, staleLedger);
};

const staleLedger = (): Error => errors.conflict('STALE_WRITE', 'The schedule changed while saving. Reload and try again.');

/**
 * Commits a ledger command. Writers that reach the same items at the same instant are cancelled with
 * TransactionConflict (sometimes both); that is the same lost race as a stale version, so it is STALE_WRITE too.
 */
export const commitLedger = async (tx: Transaction): Promise<void> => {
  try {
    await tx.commit();
  } catch (err) {
    if (err instanceof TransactionConflictError) throw staleLedger();
    throw err;
  }
};

/** Match ids of every slot `owner` has in any ledger day of the venue (setTournamentVenue refuses while one is open). */
export const ownedSlotIds = async (table: Table, venueId: string, owner: string): Promise<string[]> =>
  (await loadVenueLedgers(table, venueId)).flatMap((stored) => Object.keys(stored.ledger.slots).filter((id) => stored.ledger.slots[id].owner === owner));

// ------------------------------------------------------------------ venue-local time

/** Minutes east of UTC of `timeZone` at the instant `at`. */
const offsetMinutes = (at: Date, timeZone: string): number => {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  );
  const asUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
  return Math.round((asUtc - at.getTime()) / 60_000);
};

/** The instant a venue-local day starts (its midnight in `timeZone`), the origin of ledger minutes. */
export const venueDayStart = (day: string, timeZone: string): Date => {
  const midnightUtc = Date.parse(`${day}T00:00:00.000Z`);
  // Two passes settle the offset when midnight is near a DST change.
  let guess = midnightUtc - offsetMinutes(new Date(midnightUtc), timeZone) * 60_000;
  guess = midnightUtc - offsetMinutes(new Date(guess), timeZone) * 60_000;
  return new Date(guess);
};

export const minutesToIso = (dayStart: Date, minutes: number): string => new Date(dayStart.getTime() + minutes * 60_000).toISOString();

// ------------------------------------------------------------------ plan copies

/** Written by the pre-ledger publish; the web app reads publishedAt as published, so a draft or removed slot clears it. */
const OLD_PUBLISH = { publishedAt: null, publishedBy: null } as const;

/** The plan fields a slot puts on its match (null clears them). */
export const planFields = (slot: LedgerSlot | undefined, dayStart: Date): Record<string, unknown> => {
  // A removed slot takes its published copy with it: the match is no longer planned anywhere the public can see.
  if (!slot) return { plannedStartAt: null, plannedEndAt: null, plannedCourtId: null, lockedTime: null, scheduleStatus: null, publishedStartAt: null, publishedEndAt: null, publishedCourtId: null, ...OLD_PUBLISH };
  const published = slot.flags.includes('P');
  const startAt = minutesToIso(dayStart, slot.start);
  const endAt = minutesToIso(dayStart, slot.end);
  return {
    plannedStartAt: startAt,
    plannedEndAt: endAt,
    plannedCourtId: slot.courtId,
    lockedTime: slot.flags.includes('L') ? true : null,
    scheduleStatus: published ? 'published' : 'draft',
    // The public page reads the published copy; it changes only while the slot carries P, so unpublishing or
    // re-planning a draft never blanks the times people already saw.
    ...(published ? { publishedStartAt: startAt, publishedEndAt: endAt, publishedCourtId: slot.courtId } : OLD_PUBLISH),
  };
};

/**
 * Writes the plan copy of one match at ledger version `planVer` of `day`. Versions count per venue day, so they are
 * compared only within the same day: a copy from another day is replaced by a set (the match moved here), and left
 * alone by a removal (the match moved away and that day now owns the copy).
 * No condition on the match's own `ver`, and no bump of it: the ledger, not the match, decides the plan.
 */
const writePlanCopy = async (table: Table, tournamentId: string, matchId: string, fields: Record<string, unknown>, planVer: number, day: string, now: string): Promise<void> => {
  let ref;
  try {
    ref = await resolveMatchRef(table, tournamentId, matchId);
  } catch {
    return; // a match deleted since it was planned has no copy to keep
  }
  const sets: string[] = ['planVer = :v', 'planDay = :day', 'updatedAt = :now'];
  const removes: string[] = [];
  const names: Record<string, string> = {};
  const values: Record<string, unknown> = { ':v': planVer, ':day': day, ':now': now };
  for (const [field, value] of Object.entries(fields)) {
    names[`#${field}`] = field;
    if (value === null) removes.push(`#${field}`);
    else {
      sets.push(`#${field} = :${field}`);
      values[`:${field}`] = value;
    }
  }
  try {
    await table.update({
      Key: bracketKeys.matchState(tournamentId, ref.scope, ref.bracketMatchId),
      // No ADD ver: a plan copy is not a match change, so a scorer's If-Match on a live match stays valid (planVer orders copies).
      UpdateExpression: `SET ${sets.join(', ')}${removes.length ? ` REMOVE ${removes.join(', ')}` : ''}`,
      // A set lands only while this day holds the plan claim (or no day does), so a late copy from a day the match has
      // since left cannot overwrite the newer day's copy.
      ConditionExpression: fields.plannedStartAt === null
        ? 'attribute_exists(PK) AND planDay = :day AND planVer < :v'
        : 'attribute_exists(PK) AND (attribute_not_exists(#claim) OR begins_with(#claim, :day)) AND (attribute_not_exists(planDay) OR planDay <> :day OR planVer < :v)',
      ExpressionAttributeNames: { ...names, ...(fields.plannedStartAt === null ? {} : { '#claim': PLAN_CLAIM_ATTRIBUTE }) },
      ExpressionAttributeValues: values,
    });
  } catch (err) {
    if (!isConditionalCheckFailed(err)) throw err;
  }
};

/** Concurrent copy writes per command (the spec's chunk size). */
const COPY_CHUNK = 95;

const inChunks = async (jobs: readonly (() => Promise<void>)[]): Promise<void> => {
  for (let i = 0; i < jobs.length; i += COPY_CHUNK) await Promise.all(jobs.slice(i, i + COPY_CHUNK).map((job) => job()));
};

/**
 * After a ledger commit: copy the plan of each changed match to its owner's MatchState. `before` gives the owner of a
 * removed slot. Slots of an external owner (and unowned ones) have no MatchState and are skipped.
 */
export const writePlanCopies = async (table: Table, before: VenueDayLedger, next: VenueDayLedger, changed: readonly string[], dayStart: Date, now: string): Promise<void> => {
  const jobs = changed
    .map((matchId) => {
      const slot = next.slots[matchId];
      const tournamentId = competitionOfToken((slot ?? before.slots[matchId])?.owner);
      return tournamentId ? () => writePlanCopy(table, tournamentId, matchId, planFields(slot, dayStart), next.version, next.day, now) : null;
    })
    .filter((job): job is () => Promise<void> => job !== null);
  await inChunks(jobs);
};

/** The plan copy fields of a match that reconcile compares. */
export interface PlanCopy {
  readonly planVer?: number;
  readonly planDay?: string;
  readonly plannedStartAt?: string;
  readonly plannedEndAt?: string;
  readonly plannedCourtId?: string;
  readonly scheduleStatus?: string;
  readonly lockedTime?: boolean;
}

/**
 * Repairs plan copies a crash left behind after a ledger commit: every slot of `tournamentId` whose match copy is
 * older than the ledger and differs from it is rewritten. Run at the start of every ledger command and in the
 * consistency check. Returns the repaired match ids.
 */
export const reconcilePlanCopies = async (
  table: Table,
  ledger: VenueDayLedger,
  tournamentId: string,
  dayStart: Date,
  copies: ReadonlyMap<string, PlanCopy>,
  now: string,
): Promise<string[]> => {
  const stale = Object.entries(ledger.slots)
    .filter(([matchId, slot]) => {
      if (competitionOfToken(slot.owner) !== tournamentId) return false;
      const copy = copies.get(matchId);
      if (!copy || (copy.planDay === ledger.day && (copy.planVer ?? 0) >= ledger.version)) return false;
      // A copy planned on another day belongs to that day's ledger (a match is planned on one day only).
      if (copy.planDay !== undefined && copy.planDay !== ledger.day && copy.plannedStartAt !== undefined) return false;
      const want = planFields(slot, dayStart);
      return (
        copy.plannedStartAt !== want.plannedStartAt ||
        copy.plannedEndAt !== want.plannedEndAt ||
        copy.plannedCourtId !== want.plannedCourtId ||
        copy.scheduleStatus !== want.scheduleStatus ||
        (copy.lockedTime === true) !== (want.lockedTime === true)
      );
    })
    .map(([matchId]) => matchId);
  // A slot removed after its copy was written: the copy still names this day, so clear it.
  const removed = [...copies].filter(([matchId, copy]) => copy.planDay === ledger.day && (copy.planVer ?? 0) < ledger.version && !ledger.slots[matchId]).map(([matchId]) => matchId);
  await writePlanCopies(table, ledger, ledger, stale, dayStart, now);
  await inChunks(removed.map((matchId) => () => writePlanCopy(table, tournamentId, matchId, planFields(undefined, dayStart), ledger.version, ledger.day, now)));
  return [...stale, ...removed];
};
