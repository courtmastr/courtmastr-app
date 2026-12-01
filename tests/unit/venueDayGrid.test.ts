// Planner grid (spec 03 PR 3c): the ledger is the truth for where a match sits; other holders' time is hatched with
// their name; time outside the tournament's own windows on a managed court is greyed; preview places ghosts.
import { describe, expect, it } from 'vitest';
import type { Match } from '@/types';
import { conflictNotes, dayRange, ghostMatches, ledgerMatches, shadeOf, type VenueDay } from '@/features/tournaments/utils/venueDayGrid';

const at = (hhmm: string): string => `2026-12-05T${hhmm}:00.000Z`;
const ms = (hhmm: string): number => Date.parse(at(hhmm));

const match = (id: string, over: Partial<Match> = {}): Match => ({
  id,
  tournamentId: 't1',
  categoryId: 'ms',
  round: 1,
  matchNumber: 1,
  status: 'ready',
  scores: [],
  createdAt: new Date(0),
  updatedAt: new Date(0),
  ...over,
}) as Match;

const day = (over: Partial<VenueDay> = {}): VenueDay => ({
  venueId: 'v1',
  day: '2026-12-05',
  version: 4,
  windows: [],
  slots: [],
  busy: [],
  unscheduled: [],
  planConflicts: [],
  ...over,
});

const slot = (matchId: string, courtId: string, start: string, end: string, flags: { locked?: boolean; published?: boolean } = {}) => ({
  matchId, categoryId: 'ms', courtId, startAt: at(start), endAt: at(end), locked: flags.locked ?? false, published: flags.published ?? false, people: [],
});

describe('ledgerMatches', () => {
  it('takes court, times and publish state from the slot, strips times from the day\'s unscheduled, drops the rest', () => {
    const stale = { courtId: 'old', plannedStartAt: new Date(ms('07:00')), scheduleStatus: 'published' as const, publishedAt: new Date(0) };
    const out = ledgerMatches(
      [match('m1', stale), match('m2', stale), match('m3', { plannedStartAt: new Date(ms('08:00')) }), match('other')],
      day({ slots: [slot('m1', 'c1', '09:00', '09:30')], unscheduled: ['m2', 'm3'] }),
    );
    expect(out.map((m) => m.id)).toEqual(['m1', 'm2', 'm3']);
    expect(out[0]).toMatchObject({ courtId: 'c1', plannedStartAt: new Date(ms('09:00')), plannedEndAt: new Date(ms('09:30')), scheduleStatus: 'draft', publishedAt: undefined });
    expect(out[1].plannedStartAt).toBeUndefined();
    expect(out[2].plannedStartAt).toBeUndefined();
  });

  it('marks a published slot published', () => {
    const [m] = ledgerMatches([match('m1')], day({ slots: [slot('m1', 'c1', '09:00', '09:30', { published: true })] }));
    expect(m.scheduleStatus).toBe('published');
    expect(m.publishedAt).toBeInstanceOf(Date);
  });
});

describe('ghostMatches', () => {
  it('places each previewed match at its proposed court and time as a draft', () => {
    const [g] = ghostMatches([match('m1'), match('m2')], [{ matchId: 'm1', categoryId: 'ms', courtId: 'c2', startAt: at('10:00'), endAt: at('10:30') }]);
    expect(g).toMatchObject({ id: 'm1', courtId: 'c2', plannedStartAt: new Date(ms('10:00')), scheduleStatus: 'draft' });
  });
});

describe('shadeOf', () => {
  const windows = [
    { id: 'w1', courtId: 'c1', holderName: 'Spring Open', own: true, startAt: at('09:00'), endAt: at('12:00') },
    { id: 'w2', courtId: 'c1', holderName: 'Smash Club', own: false, startAt: at('12:00'), endAt: at('13:00') },
    { id: 'w3', courtId: 'c3', holderName: 'In use', own: false, startAt: at('09:00'), endAt: at('10:00') },
  ];
  const d = day({ windows, busy: [{ courtId: 'c2', startAt: at('09:00'), endAt: at('09:30'), holderName: 'Summer League' }] });

  it('hatches another holder\'s window or planned slot with its name', () => {
    expect(shadeOf(d, 'c1', ms('12:15'), ms('12:30'))).toEqual({ kind: 'held', holderName: 'Smash Club' });
    expect(shadeOf(d, 'c2', ms('09:15'), ms('09:30'))).toEqual({ kind: 'held', holderName: 'Summer League' });
  });

  it('greys time outside the tournament\'s own windows on a court that has one', () => {
    expect(shadeOf(d, 'c1', ms('08:45'), ms('09:00'))).toEqual({ kind: 'outside' });
    expect(shadeOf(d, 'c1', ms('11:45'), ms('12:00'))).toBeNull();
  });

  it('leaves a court with no own window open outside other holders\' time', () => {
    expect(shadeOf(d, 'c3', ms('10:00'), ms('10:15'))).toBeNull();
    expect(shadeOf(d, 'c4', ms('09:00'), ms('09:15'))).toBeNull();
  });
});

describe('dayRange and conflictNotes', () => {
  it('spans every window, busy block and slot of the day', () => {
    const d = day({
      windows: [{ id: 'w', courtId: 'c1', holderName: 'X', own: true, startAt: at('09:00'), endAt: at('12:00') }],
      busy: [{ courtId: 'c2', startAt: at('08:00'), endAt: at('08:30'), holderName: 'Y' }],
      slots: [slot('m1', 'c1', '11:30', '12:30')],
    });
    expect(dayRange(d)).toEqual({ start: new Date(ms('08:00')), end: new Date(ms('12:30')) });
    expect(dayRange(day())).toBeNull();
  });

  it('names each person in two overlapping slots on the match', () => {
    const notes = conflictNotes(day({
      planConflicts: [
        { matchId: 'm1', personId: 'p1', personName: 'Ana', conflictingMatchId: 'm2', courtId: 'c1' },
        { matchId: 'm1', personId: 'p2', personName: 'Bo', conflictingMatchId: null, courtId: 'c1' },
      ],
    }));
    expect(notes.get('m1')).toBe('Ana, Bo also play at this time');
  });
});
