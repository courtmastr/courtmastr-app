// Property tests with a seeded generator (no new dependency): random command sequences must keep the invariants.
import { describe, expect, it } from 'vitest';
import {
  applyLedgerChanges,
  assignToCourt,
  attendanceConditionHolds,
  bibConditionHolds,
  claimBib,
  recordAttendance,
  callToCourt,
  completeMatch,
  createLedger,
  failedConditions,
  floorInvariantViolations,
  lockSlots,
  moveSlot,
  plannerObstacles,
  planSchedulePreview,
  setAttendance,
  slotsFromPlan,
  publishCategory,
  replanCategories,
  resetMatch,
  startMatch,
  undoCall,
  type AttendanceBook,
  type BibBook,
  type FloorResult,
  type FloorState,
  type LedgerResult,
  type LedgerSlot,
  type VenueDayLedger,
} from '../src';

/** mulberry32, as in the persistence spike: deterministic per seed. */
const rng = (seed: number): (() => number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};
const pick = <T,>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];

const PEOPLE = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8'];
const COURTS = ['C1', 'C2', 'C3'];
const REST = 10;
// 300 seeds keep the suite fast; 2,500 were run locally with zero failures. Seeds that once failed stay as regressions.
const SEEDS = Array.from({ length: 300 }, (_, i) => i + 1);
const REGRESSION_SEEDS = [301, 314, 315, 382, 395, 1072, 1108, 2490];

describe('ledger properties', () => {
  const ctx = { restMinutes: REST };
  const randomSlot = (r: () => number): LedgerSlot => {
    const start = 30 * Math.floor(r() * 12);
    const a = pick(r, PEOPLE);
    const b = pick(r, PEOPLE.filter((p) => p !== a));
    return { courtId: pick(r, COURTS), start, end: start + 30, flags: '', categoryId: pick(r, ['s', 'd']), personIds: [a, b] };
  };

  const violations = (l: VenueDayLedger): string[] => {
    const v: string[] = [];
    const slots = Object.entries(l.slots);
    for (const [i, [x, a]] of slots.entries()) {
      for (const [y, b] of slots.slice(i + 1)) {
        if (a.courtId === b.courtId && a.start < b.end && b.start < a.end) v.push(`court ${a.courtId}: ${x} and ${y}`);
        for (const p of a.personIds.filter((q) => b.personIds.includes(q))) {
          if (a.start < b.end + REST && b.start < a.end + REST) v.push(`person ${p}: ${x} and ${y}`);
        }
      }
    }
    return v;
  };

  it.each(SEEDS)('seed %i: no court holds two matches, no person is in two places, fixed slots never move, version +1 per change that changed something', (seed) => {
    const r = rng(seed);
    let l = createLedger('v', 'd');
    for (let step = 0; step < 60; step += 1) {
      const ids = Object.keys(l.slots);
      const op = r();
      let result: LedgerResult;
      if (op < 0.35 || ids.length === 0) result = applyLedgerChanges(l, { [`m${step}`]: randomSlot(r) }, ctx);
      else if (op < 0.6) {
        const s = randomSlot(r);
        result = moveSlot(l, pick(r, ids), { courtId: s.courtId, start: s.start, end: s.end }, ctx);
      } else if (op < 0.7) result = lockSlots(l, [pick(r, ids)], ctx);
      else if (op < 0.75) result = publishCategory(l, pick(r, ['s', 'd']), ctx);
      else {
        const cat = pick(r, ['s', 'd']);
        const planned = Object.fromEntries(Array.from({ length: 3 }, (_, i) => [`r${step}-${i}`, { ...randomSlot(r), categoryId: cat }]));
        result = replanCategories(l, [cat], planned, ctx);
      }
      if (!result.ok) continue;
      expect(result.ledger.version).toBe(l.version + (result.changed.length > 0 ? 1 : 0));
      for (const [id, slot] of Object.entries(l.slots)) {
        if (slot.flags.includes('L') || slot.flags.includes('P')) {
          const after = result.ledger.slots[id];
          expect([after?.courtId, after?.start, after?.end]).toEqual([slot.courtId, slot.start, slot.end]);
        }
      }
      expect(violations(result.ledger)).toEqual([]);
      l = result.ledger;
    }
  });
});

/**
 * The second write on top of the state the first write left, as DynamoDB applies it: per attribute (`SET onDeck`,
 * `SET st`), never a whole-item put, so a field the second write did not change keeps the first write's value.
 */
function overlay(base: FloorState, read: FloorState, written: FloorState): FloorState {
  const same = (x: unknown, y: unknown): boolean => JSON.stringify(x) === JSON.stringify(y);
  const merge = <T extends object>(b: Record<string, T>, r: Record<string, T>, w: Record<string, T>): Record<string, T> => {
    const out = { ...b };
    for (const [k, item] of Object.entries(w)) {
      const before = (r[k] ?? {}) as Record<string, unknown>;
      const after = item as Record<string, unknown>;
      const merged: Record<string, unknown> = { ...((b[k] ?? {}) as Record<string, unknown>) };
      for (const field of new Set([...Object.keys(before), ...Object.keys(after)])) {
        if (same(before[field], after[field])) continue;
        if (after[field] === undefined) delete merged[field];
        else merged[field] = after[field];
      }
      out[k] = merged as T;
    }
    return out;
  };
  return {
    ...base,
    courts: merge(base.courts, read.courts, written.courts),
    matches: merge(base.matches, read.matches, written.matches),
    persons: merge(base.persons, read.persons, written.persons),
    attendance: merge(base.attendance, read.attendance, written.attendance),
  };
}

describe('planner and ledger agree', () => {
  it.each(SEEDS)('seed %i: every plan the planner returns is accepted by the ledger', (seed) => {
    const r = rng(seed);
    const dayStart = new Date('2026-12-05T00:00:00.000Z');
    const rest = pick(r, [0, 5, 10, 15, 20]);
    const courtBreak = pick(r, [0, 5, 10]);
    const duration = pick(r, [20, 30, 40]);
    const ctx = { restMinutes: rest, courtBufferMinutes: courtBreak };
    let l = createLedger('v', 'd');
    for (let i = 0; i < 4; i += 1) {
      const start = 540 + 10 * Math.floor(r() * 30);
      const a = pick(r, PEOPLE);
      const tried = applyLedgerChanges(l, { [`fx${i}`]: { courtId: pick(r, COURTS), start, end: start + duration, flags: 'L', categoryId: pick(r, ['s', 'd']), personIds: [a, pick(r, PEOPLE.filter((p) => p !== a))] } }, ctx);
      if (tried.ok) l = tried.ledger;
    }
    const matches = Array.from({ length: 10 }, (_, i) => {
      const a = pick(r, PEOPLE);
      return { id: `m${i}`, categoryId: pick(r, ['s', 'd']), participantIds: [a, pick(r, PEOPLE.filter((p) => p !== a))], roundNumber: 1, status: 'pending', createdAt: new Date(0), ...(r() < 0.3 ? { durationMinutes: duration + 10 } : {}) };
    });
    const plan = planSchedulePreview({
      tournamentId: 't',
      startAt: new Date(dayStart.getTime() + 540 * 60_000),
      courtIds: COURTS,
      mode: pick(r, ['sequential', 'parallel_locked', 'parallel_flexible'] as const),
      matchDurationMinutes: duration,
      courtBreakMinutes: courtBreak,
      playerBreakMinutes: rest,
      categories: [
        { categoryId: 's', priority: 1, minCourts: 1, allowBorrowedCourts: true },
        { categoryId: 'd', priority: 2, minCourts: 1, allowBorrowedCourts: true },
      ],
      matches,
      existingAssignments: plannerObstacles(l, ['s', 'd'], dayStart),
    });
    const people = Object.fromEntries(matches.map((m) => [m.id, m.participantIds]));
    const result = replanCategories(l, ['s', 'd'], slotsFromPlan(plan.assignments, people, dayStart), ctx);
    expect(result.ok ? [] : result.conflicts).toEqual([]);
  });
});

describe('floor properties', () => {
  const rules = { restMinutes: REST };
  const initial = (r: () => number): FloorState => ({
    courts: Object.fromEntries(COURTS.map((id) => [id, { id }])),
    matches: Object.fromEntries(
      Array.from({ length: 8 }, (_, i) => {
        const a = pick(r, PEOPLE);
        return [`m${i}`, { id: `m${i}`, personIds: [a, pick(r, PEOPLE.filter((p) => p !== a))], status: 'ready' as const }];
      }),
    ),
    persons: {},
    attendance: Object.fromEntries(PEOPLE.map((p) => [p, { disposition: r() < 0.85 ? ('present' as const) : ('late' as const), version: 1 }])),
  });
  const randomCommand = (r: () => number, now: number): ((s: FloorState) => FloorResult) => {
    const matchId = `m${Math.floor(r() * 8)}`;
    const courtId = pick(r, COURTS);
    const personId = pick(r, PEOPLE);
    const disposition = pick(r, ['present', 'late', 'absent'] as const);
    const override = r() < 0.3 ? { reason: 'organizer' } : undefined;
    return pick(r, [
      (s: FloorState) => assignToCourt(s, { matchId, courtId, now }, rules, override),
      (s: FloorState) => callToCourt(s, { matchId, courtId, now }, rules, override),
      (s: FloorState) => setAttendance(s, { personId, disposition }),
      (s: FloorState) => undoCall(s, { matchId, courtId }),
      (s: FloorState) => startMatch(s, { matchId, courtId }),
      (s: FloorState) => completeMatch(s, { matchId, now }),
      (s: FloorState) => resetMatch(s, { matchId }),
    ]);
  };

  it.each([...SEEDS, ...REGRESSION_SEEDS])('seed %i: courts, matches and claims stay consistent, and a write whose conditions hold is still valid', (seed) => {
    const r = rng(seed);
    let s = initial(r);
    for (let now = 0; now < 300; now += 3) {
      // Two desks decide from the same read; the first write lands.
      const first = randomCommand(r, now)(s);
      const secondCmd = randomCommand(r, now);
      const second = secondCmd(s);
      // A decision's own conditions always hold on the state it was decided on.
      if (second.ok) expect(failedConditions(s, second.conditions)).toEqual([]);
      if (!first.ok) continue;
      expect(failedConditions(s, first.conditions)).toEqual([]);
      expect(floorInvariantViolations(first.state)).toEqual([]);
      if (second.ok && failedConditions(first.state, second.conditions).length === 0) {
        // DynamoDB would accept the second write: its items land on top of the first write. Deciding it on the new
        // state must agree, and must produce exactly that state.
        const replay = secondCmd(first.state);
        expect(replay.ok).toBe(true);
        const landed = overlay(first.state, s, second.state);
        expect(floorInvariantViolations(landed)).toEqual([]);
        if (replay.ok) expect(landed).toEqual(replay.state);
      }
      s = first.state;
    }
  });
});

describe('check-in desk properties', () => {
  it.each(SEEDS.slice(0, 100))('seed %i: attendance and bib conditions hold on the book they were decided on', (seed) => {
    const r = rng(seed);
    let att: AttendanceBook = {};
    let bibs: BibBook = { byNumber: {}, byPerson: {} };
    for (let i = 0; i < 60; i += 1) {
      const personId = pick(r, PEOPLE);
      const a = recordAttendance(att, personId, pick(r, ['present', 'late', 'absent', 'standby'] as const));
      if (a.condition) expect(attendanceConditionHolds(att, a.condition)).toBe(true);
      att = a.book;
      const b = claimBib(bibs, personId, r() < 0.5 ? 1 + Math.floor(r() * 10) : undefined);
      if (b.ok && b.condition) expect(bibConditionHolds(bibs, b.condition)).toBe(true);
      if (b.ok) bibs = b.book;
    }
  });
});
