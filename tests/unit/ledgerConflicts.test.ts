// Planner moves (spec 03 PR 3c): a refused move names the rule, the people or court, and the conflicting slot; only a
// refusal made entirely of rest conflicts can be moved anyway.
process.env.TZ = 'UTC';

import { describe, expect, it } from 'vitest';
import { ApiError } from '@/services/api';
import { ledgerRefusal, windowRefusal } from '@/features/tournaments/utils/ledgerConflicts';
import type { VenueDay } from '@/features/tournaments/utils/venueDayGrid';

const at = (hhmm: string): string => `2026-12-05T${hhmm}:00.000Z`;

const day: VenueDay = {
  venueId: 'v1',
  day: '2026-12-05',
  version: 3,
  windows: [],
  busy: [],
  unscheduled: ['m1'],
  planConflicts: [],
  slots: [
    { matchId: 'm2', categoryId: 'ms', courtId: 'c1', startAt: at('10:00'), endAt: at('10:30'), locked: false, published: false, people: [{ personId: 'p1', name: 'Ana' }] },
  ],
};

const names = { court: (id: string | null) => (id === 'c1' ? 'Court 1' : 'Court 2'), match: (id: string) => (id === 'm2' ? "Men's Singles M2" : 'this match') };

const refused = (conflicts: Array<Record<string, unknown>>): ApiError =>
  new ApiError(409, { type: 'about:blank', status: 409, title: 'Conflict', code: String(conflicts[0].code), ...{ conflicts } });

const base = { matchId: 'm1', conflictingMatchId: null, courtId: 'c1', personId: null, nextFreeAt: null, overridable: false };

describe('ledgerRefusal', () => {
  it('names the court, the slot holding it and until when', () => {
    const r = ledgerRefusal(refused([{ ...base, code: 'COURT_OVERLAP', conflictingMatchId: 'm2', nextFreeAt: at('10:30') }]), day, names);
    expect(r).toEqual({ lines: ["Court 1 is taken by Men's Singles M2 (10:00 to 10:30)."], canMoveAnyway: false });
  });

  it('names another holder without saying which of its matches', () => {
    const r = ledgerRefusal(refused([{ ...base, code: 'COURT_OVERLAP', holderName: 'Smash Club' }]), day, names);
    expect(r?.lines).toEqual(['Court 1 is held by Smash Club at that time.']);
  });

  it('names the person and the match they already play', () => {
    const r = ledgerRefusal(refused([{ ...base, code: 'PLAYER_OVERLAP', conflictingMatchId: 'm2', personId: 'p1' }]), day, names);
    expect(r?.lines).toEqual(["Ana is already playing Men's Singles M2 (10:00 to 10:30)."]);
  });

  it('allows moving anyway only when every conflict is a rest conflict', () => {
    const rest = { ...base, code: 'PLAYER_REST', conflictingMatchId: 'm2', personId: 'p1', overridable: true };
    expect(ledgerRefusal(refused([rest]), day, names)).toEqual({
      lines: ["Ana would not get the minimum rest around Men's Singles M2 (10:00 to 10:30)."],
      canMoveAnyway: true,
    });
    expect(ledgerRefusal(refused([rest, { ...base, code: 'OUTSIDE_WINDOW' }]), day, names)?.canMoveAnyway).toBe(false);
  });

  it('words window and lock refusals plainly', () => {
    const r = ledgerRefusal(refused([{ ...base, code: 'OUTSIDE_WINDOW' }, { ...base, code: 'SCHEDULE_ASSIGNMENT_LOCKED', conflictingMatchId: 'm2' }]), day, names);
    expect(r?.lines).toEqual([
      "Court 1 is outside the tournament's court time for this day.",
      "Men's Singles M2 is locked or published. Unlock or unpublish it first.",
    ]);
  });

  it('is null for anything that is not a ledger conflict', () => {
    expect(ledgerRefusal(new ApiError(500, { code: 'INTERNAL' }), day, names)).toBeNull();
    expect(ledgerRefusal(new Error('network'), day, names)).toBeNull();
  });
});

describe('windowRefusal', () => {
  const court = (id: string | null) => (id === 'c1' ? 'Court 1' : 'The court');

  it('names who holds the court and until when', () => {
    const err = new ApiError(409, { status: 409, code: 'COURT_WINDOW_CONFLICT', ...{ holderName: 'Smash Club', courtId: 'c1', until: at('11:00') } });
    expect(windowRefusal(err, court)).toBe('Court 1 is held by Smash Club until 11:00.');
  });

  it('says how many planned matches block removing a window', () => {
    const err = new ApiError(409, { status: 409, code: 'OUTSIDE_WINDOW', ...{ matchIds: ['m1', 'm2'] } });
    expect(windowRefusal(err, court)).toBe('2 planned matches are in this time. Move them first.');
  });

  it('is null for anything else', () => {
    expect(windowRefusal(new ApiError(409, { code: 'STALE_WRITE' }), court)).toBeNull();
    expect(windowRefusal(new Error('x'), court)).toBeNull();
  });
});
