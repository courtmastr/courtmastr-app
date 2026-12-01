import { describe, expect, it } from 'vitest';
import {
  bookCourtWindow,
  createLedger,
  lockSlots,
  placeSlot,
  planConflictsOf,
  publishCategory,
  releaseCourtWindow,
  replanCategories,
  unlockSlots,
  unpublishCategory,
  type LedgerSlot,
  type VenueDayLedger,
} from '../src';

const ctx = { restMinutes: 15 };
const slot = (courtId: string, start: number, personIds: string[], categoryId = 'singles', flags = ''): LedgerSlot => ({ courtId, start, end: start + 30, flags, categoryId, personIds });
const must = <T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> => {
  if (!r.ok) throw new Error(`expected ok: ${JSON.stringify(r)}`);
  return r as Extract<T, { ok: true }>;
};
const seeded = (): VenueDayLedger =>
  must(replanCategories(createLedger('v1', '2026-12-05'), ['singles'], { m1: slot('c1', 0, ['a', 'b']), m2: slot('c2', 0, ['c', 'd']) }, ctx)).ledger;

describe('ledger commands for slice 3', () => {
  it('unlock removes only the lock flag, bumps the version once, and lets the slot move again', () => {
    const locked = must(lockSlots(must(publishCategory(seeded(), 'singles', ctx)).ledger, ['m1'], ctx)).ledger;
    expect(locked.slots.m1.flags).toBe('LP');
    const unlocked = must(unlockSlots(locked, ['m1'], ctx));
    expect(unlocked.ledger.slots.m1.flags).toBe('P');
    expect(unlocked.ledger.version).toBe(locked.version + 1);
    const draft = must(unpublishCategory(unlocked.ledger, 'singles', ctx)).ledger;
    expect(must(placeSlot(draft, 'm1', { courtId: 'c1', start: 60, end: 90, categoryId: 'singles', personIds: ['a', 'b'] }, ctx)).ledger.slots.m1.start).toBe(60);
  });

  it('a flag command that changes nothing keeps the version and reports no change', () => {
    const ledger = seeded();
    const result = must(unlockSlots(ledger, ['m1', 'missing'], ctx));
    expect(result.ledger).toBe(ledger);
    expect(result.changed).toEqual([]);
    const published = must(publishCategory(ledger, 'singles', ctx)).ledger;
    expect(must(publishCategory(published, 'singles', ctx)).ledger.version).toBe(published.version);
  });

  it('unpublish removes the publish flag from every slot of the category and keeps locks', () => {
    const ledger = must(lockSlots(must(publishCategory(seeded(), 'singles', ctx)).ledger, ['m2'], ctx)).ledger;
    const result = must(unpublishCategory(ledger, 'singles', ctx));
    expect(result.ledger.slots.m1.flags).toBe('');
    expect(result.ledger.slots.m2.flags).toBe('L');
    expect(result.changed.sort()).toEqual(['m1', 'm2']);
  });

  it('places an unscheduled match as a draft, refuses a collision, and moves an existing slot', () => {
    const ledger = seeded();
    const placed = must(placeSlot(ledger, 'm3', { courtId: 'c1', start: 45, end: 75, categoryId: 'singles', personIds: ['e', 'f'] }, ctx));
    expect(placed.ledger.slots.m3).toEqual({ courtId: 'c1', start: 45, end: 75, flags: '', categoryId: 'singles', personIds: ['e', 'f'] });
    const clash = placeSlot(ledger, 'm3', { courtId: 'c1', start: 10, end: 40, categoryId: 'singles', personIds: ['e', 'f'] }, ctx);
    expect(clash.ok).toBe(false);
    if (!clash.ok) expect(clash.conflicts.map((c) => c.code)).toContain('COURT_OVERLAP');
    // Moving keeps the stored flags and people; the caller's people are ignored for an existing slot.
    const moved = must(placeSlot(ledger, 'm1', { courtId: 'c1', start: 60, end: 90, categoryId: 'singles', personIds: [] }, ctx));
    expect(moved.ledger.slots.m1).toMatchObject({ start: 60, personIds: ['a', 'b'] });
  });

  it('a locked slot cannot be placed elsewhere; rest is lifted only with a reason', () => {
    const locked = must(lockSlots(seeded(), ['m1'], ctx)).ledger;
    expect(placeSlot(locked, 'm1', { courtId: 'c1', start: 90, end: 120, categoryId: 'singles', personIds: [] }, ctx).ok).toBe(false);
    const tired = placeSlot(seeded(), 'm3', { courtId: 'c1', start: 35, end: 65, categoryId: 'singles', personIds: ['a', 'x'] }, ctx);
    expect(tired.ok).toBe(false);
    expect(placeSlot(seeded(), 'm3', { courtId: 'c1', start: 35, end: 65, categoryId: 'singles', personIds: ['a', 'x'] }, ctx, { reason: 'player asked' }).ok).toBe(true);
  });

  it('releases a window by id, refuses while own slots sit in it, and bumps both versions', () => {
    const booked = must(bookCourtWindow(seeded(), { id: 'w1', courtId: 'c1', holder: 't1', start: 0, end: 180 })).ledger;
    const refused = releaseCourtWindow(booked, 'w1', ['m1']);
    expect(refused).toEqual({ ok: false, code: 'OUTSIDE_WINDOW', matchIds: ['m1'] });
    const released = releaseCourtWindow(booked, 'w1', ['m2']);
    expect(released.ok).toBe(true);
    if (released.ok) {
      expect(released.ledger.windows).toEqual([]);
      expect(released.ledger.version).toBe(booked.version + 1);
      expect(released.ledger.windowsVersion).toBe(booked.windowsVersion + 1);
    }
    expect(releaseCourtWindow(booked, 'nope', [])).toEqual({ ok: false, code: 'WINDOW_NOT_FOUND' });
  });

  it('a window never covers another competition\'s slot; its own slots and unowned ones do not block', () => {
    const ledger = must(replanCategories(createLedger('v1', 'd'), ['singles'], { m1: { ...slot('c1', 60, ['a']), owner: 'l:league' }, m2: { ...slot('c2', 60, ['b']), owner: 't:t1' }, m3: slot('c3', 60, ['c']) }, ctx)).ledger;
    expect(bookCourtWindow(ledger, { id: 'w1', courtId: 'c1', holder: 't:t1', start: 0, end: 180 })).toEqual({ ok: false, code: 'COURT_WINDOW_CONFLICT', holder: 'l:league', courtId: 'c1', until: 90 });
    expect(bookCourtWindow(ledger, { id: 'w1', courtId: 'c1', holder: 't:t1', start: 90, end: 180 }).ok).toBe(true);
    expect(bookCourtWindow(ledger, { id: 'w2', courtId: 'c2', holder: 't:t1', start: 0, end: 180 }).ok).toBe(true);
    expect(bookCourtWindow(ledger, { id: 'w3', courtId: 'c3', holder: 't:t1', start: 0, end: 180 }).ok).toBe(true);
  });

  it('plan conflicts: a person filled in later who is also planned on another court at that time', () => {
    const ledger = must(replanCategories(createLedger('v1', 'd'), ['singles'], { m1: slot('c1', 0, ['a', 'b']), final: slot('c2', 10, []) }, ctx)).ledger;
    expect(planConflictsOf(ledger, {})).toEqual([]);
    const found = planConflictsOf(ledger, { final: ['a', 'z'] });
    expect(found).toEqual([
      { matchId: 'm1', personId: 'a', conflictingMatchId: 'final', courtId: 'c2' },
      { matchId: 'final', personId: 'a', conflictingMatchId: 'm1', courtId: 'c1' },
    ]);
    // Slots that do not overlap are not a plan conflict; rest is the planner's business.
    const later = must(replanCategories(createLedger('v1', 'd'), ['singles'], { m1: slot('c1', 0, ['a']), m2: slot('c2', 45, ['a']) }, ctx)).ledger;
    expect(planConflictsOf(later, {})).toEqual([]);
  });
});
