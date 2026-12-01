// Spec 02 section 4.1: blocker text by name, never an id.
import { describe, expect, it } from 'vitest';
import { blockerText, blockersOfProblem, formatClock, hasHardBlocker, onlySoftBlockers, type AssignmentBlocker } from '@/features/tournaments/utils/blockerText';

const b = (overrides: Partial<AssignmentBlocker> & Pick<AssignmentBlocker, 'code'>): AssignmentBlocker => ({ soft: false, ...overrides });

describe('blockerText', () => {
  it.each([
    [b({ code: 'PLAYER_BUSY', personName: 'Pat', courtName: 'Court 2' }), 'Pat is on Court 2'],
    [b({ code: 'PERSON_ON_COURT', personName: 'Lee', courtName: 'Court 1' }), 'Lee is on Court 1'],
    [b({ code: 'NOT_CHECKED_IN', soft: true, personName: 'Quinn' }), 'Quinn is not checked in'],
    [b({ code: 'PARTICIPANT_MISSING' }), 'Waiting for an opponent'],
    [b({ code: 'COURT_BUSY', courtName: 'Court 3' }), 'Court 3 is in use'],
    [b({ code: 'COURT_MAINTENANCE', courtName: 'Court 4' }), 'Court 4 is closed'],
    [b({ code: 'ON_DECK_TAKEN', courtName: 'Court 5' }), 'Court 5 already has a match on deck'],
    [b({ code: 'WRONG_STATE' }), 'This match cannot go on court now'],
  ])('%o reads "%s"', (blocker, text) => {
    expect(blockerText(blocker)).toBe(text);
  });

  it('formats rest time in the tournament timezone', () => {
    const rest = b({ code: 'REST_TIME', soft: true, personName: 'Rae', nextFreeAt: '2026-12-01T15:05:00.000Z' });
    expect(blockerText(rest, 'America/Chicago')).toBe('Rae is resting until 09:05');
    expect(blockerText(rest, 'UTC')).toBe('Rae is resting until 15:05');
  });

  it('falls back to "A player" and generic court text, never an id', () => {
    const text = blockerText(b({ code: 'PLAYER_BUSY', personId: 'p-123', courtId: 'c-9', personName: null, courtName: null }));
    expect(text).toBe('A player is on another court');
    expect(text).not.toContain('p-123');
    expect(blockerText(b({ code: 'COURT_BUSY', courtId: 'c-9' }))).toBe('This court is in use');
    expect(blockerText(b({ code: 'REST_TIME', soft: true, personName: '  ' }))).toBe('A player is resting');
  });

  it('formatClock survives an unknown timezone and a bad date', () => {
    expect(formatClock('2026-12-01T15:05:00.000Z', 'Not/AZone')).toMatch(/^\d{2}:\d{2}$/);
    expect(formatClock('nope')).toBe('');
  });
});

describe('blocker helpers', () => {
  it('splits hard and soft', () => {
    const soft = [b({ code: 'REST_TIME', soft: true }), b({ code: 'NOT_CHECKED_IN', soft: true })];
    expect(onlySoftBlockers(soft)).toBe(true);
    expect(hasHardBlocker(soft)).toBe(false);
    const mixed = [...soft, b({ code: 'PLAYER_BUSY' })];
    expect(onlySoftBlockers(mixed)).toBe(false);
    expect(hasHardBlocker(mixed)).toBe(true);
    expect(onlySoftBlockers([])).toBe(false);
  });

  it('reads the blockers extension of a problem body', () => {
    expect(blockersOfProblem({ status: 409, blockers: [{ code: 'PLAYER_BUSY', soft: false }, { junk: true }] })).toEqual([{ code: 'PLAYER_BUSY', soft: false }]);
    expect(blockersOfProblem({ status: 409 })).toEqual([]);
    expect(blockersOfProblem(null)).toEqual([]);
  });
});
