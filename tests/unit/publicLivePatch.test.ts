import { describe, expect, it } from 'vitest';
import { toMatchSnapshot } from '@courtmastr/services-projector';
import { makePublicMatch } from '@tests/fixtures/publicReadModels';
import {
  isPublicMatch,
  mergeLive,
  newer,
  patchAll,
  patchBracket,
  patchCourtEvent,
  patchCourts,
  patchLive,
  patchMatchMap,
  patchParticipantSchedules,
  patchSchedule,
  patchSnapshot,
  toSnapshot,
  type LiveModels,
} from '@/stores/publicLivePatch';

const m = (version: number, over: Parameters<typeof makePublicMatch>[0] = {}) => makePublicMatch({ version, ...over });

describe('publicLivePatch', () => {
  it('guards and compares versions', () => {
    expect(isPublicMatch(m(1))).toBe(true);
    expect(isPublicMatch({ id: 'x' })).toBe(false);
    expect(newer(m(2), m(1))).toBe(true);
    expect(newer(m(1), m(1))).toBe(false);
    expect(newer(m(0), undefined)).toBe(true);
  });

  it('spec 02: applies a courtUpdated with the called match, and asks for a refetch when it cannot', () => {
    const courts = [{ id: 'c1', name: 'Court 1', status: 'available' as const, currentMatch: null, onDeckMatch: null, calledAt: null }];
    const called = m(3, { id: 'm9' });
    const patched = patchCourtEvent(courts, { courtId: 'c1', court: { status: 'available' }, currentMatch: null, onDeckMatch: called, calledAt: '2026-12-01T10:00:00Z' });
    expect(patched?.[0]).toMatchObject({ onDeckMatch: called, calledAt: '2026-12-01T10:00:00Z', currentMatch: null });
    expect(patchCourtEvent(courts, { courtId: 'c1', court: {} })).toBeNull(); // older server: no on-deck fields
    expect(patchCourtEvent(courts, { courtId: 'c2', court: {}, currentMatch: null, onDeckMatch: null })).toBeNull();
    const cleared = patchCourtEvent(patched ?? [], { courtId: 'c1', court: { status: 'in_use' }, currentMatch: called, onDeckMatch: null, calledAt: null });
    expect(cleared?.[0]).toMatchObject({ status: 'in_use', currentMatch: called, onDeckMatch: null, calledAt: null });
    // The planned next match that moved onto the court is no longer next; a venue holder is copied, and dropped when gone.
    const withNext = [{ ...courts[0], nextMatch: called }];
    const moved = patchCourtEvent(withNext, { courtId: 'c1', court: { status: 'in_use', heldBy: { holderName: 'Other event' } }, currentMatch: called, onDeckMatch: null });
    expect(moved?.[0]).toMatchObject({ nextMatch: null, heldBy: { holderName: 'Other event' } });
    expect(patchCourtEvent(moved ?? [], { courtId: 'c1', court: { status: 'available' }, currentMatch: null, onDeckMatch: null })?.[0].heldBy).toBeUndefined();
  });

  it('replaces by id when newer and keeps the same reference otherwise', () => {
    const schedule = { tournamentId: 't1', items: [m(1), m(1, { id: 'm2' })], nextCursor: null };
    expect(patchSchedule(schedule, m(1, { score: '3-0' }))).toBe(schedule);
    expect(patchSchedule(schedule, m(2, { id: 'other' }))).toBe(schedule);
    const patched = patchSchedule(schedule, m(2, { score: '3-0' }));
    expect(patched).not.toBe(schedule);
    expect(patched?.items[0].score).toBe('3-0');
    expect(patched?.items[1]).toBe(schedule.items[1]);

    const map = { m1: m(1) };
    expect(patchMatchMap(map, m(1))).toBe(map);
    expect(patchMatchMap(map, m(2)).m1.version).toBe(2);
    expect(patchMatchMap(map, m(2, { id: 'untracked' }))).toBe(map);

    const courts = [{ id: 'c1', name: 'Court 1', status: 'in_use' as const, currentMatch: m(1), nextMatch: null }];
    expect(patchCourts(courts, m(1))).toBe(courts);
    expect(patchCourts(courts, m(3, { score: '5-4' }))[0].currentMatch?.score).toBe('5-4');

    const ps = { r1: { participant: { registrationId: 'r1', displayName: 'Alex Kim', categoryId: 'cat-1' }, matches: [m(1)] } };
    expect(patchParticipantSchedules(ps, m(1))).toBe(ps);
    expect(patchParticipantSchedules(ps, m(2)).r1.matches[0].version).toBe(2);
  });

  it('inserts a match that went on court and drops one that completed', () => {
    const live = [m(1, { id: 'a', courtId: 'c1', status: 'in_progress' })];
    const started = patchLive(live, m(1, { id: 'b', courtId: 'c2', status: 'in_progress' }));
    expect(started.map((x) => x.id)).toEqual(['a', 'b']);
    const done = patchLive(started, m(2, { id: 'a', courtId: 'c1', status: 'completed' }));
    expect(done.map((x) => x.id)).toEqual(['b']);
    expect(patchLive(done, m(1, { id: 'z', status: 'upcoming' }))).toBe(done);
  });

  it('patches bracket and snapshot rows, keeping matchNumber', () => {
    const bracket = { categoryId: 'cat-1', bracket: { rounds: [{ label: 'Final', matches: [{ ...toSnapshot(m(1)), matchNumber: 7 }] }] } };
    const patched = patchBracket(bracket, m(2, { score: '21-10' }));
    expect(patched.bracket?.rounds[0].matches[0]).toMatchObject({ score: '21-10', matchNumber: 7, version: 2 });
    expect(patchBracket(bracket, m(1))).toBe(bracket);

    const snapshot = {
      meta: { tournamentId: 't1', slug: 'spring-open', name: 'Spring Open', startDate: '2026-03-01', endDate: '2026-03-02', pushedAt: '2026-03-01T10:00:00Z' },
      categories: [{ id: 'cat-1', name: 'MS', format: 'single_elimination', schedule: [toSnapshot(m(1))], pools: [], standings: [] }],
    };
    expect(patchSnapshot(snapshot, m(1))).toBe(snapshot);
    expect(patchSnapshot(snapshot, m(2, { score: '1-0' }))?.categories[0].schedule[0].score).toBe('1-0');
  });

  it('mergeLive keeps a live copy over an older poll and yields to a newer one', () => {
    const base: LiveModels = { schedule: null, liveMatches: [], courts: [], matches: {}, participantSchedules: {}, brackets: {}, snapshot: null };
    const held = new Map([['m1', { match: m(5, { score: '5-0' }) }]]);
    expect(mergeLive({ ...base, matches: { m1: m(3, { score: '3-0' }) } }, held).matches.m1.score).toBe('5-0');
    expect(mergeLive({ ...base, matches: { m1: m(6, { score: '6-0' }) } }, held).matches.m1.score).toBe('6-0');
    expect(patchAll(base, m(1))).toEqual(base);
  });

  it('toSnapshot matches the projector field list', () => {
    const full = m(4, { time: '2026-03-01T09:00:00Z', endTime: '2026-03-01T09:30:00Z', court: 'Court 1', score: '21-19', winnerId: 'r1', poolLabel: 'A', round: 'R1', courtId: 'c1', games: [] });
    expect(toSnapshot(full)).toEqual(toMatchSnapshot(full));
    expect(toSnapshot(m(1))).toEqual(toMatchSnapshot(m(1)));
  });
});
