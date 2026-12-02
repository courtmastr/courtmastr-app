// Spec 05 5b: lineup grouping and leftover, and the text of a refused lock or close.
import { describe, expect, it } from 'vitest';
import { ApiError } from '@/services/api';
import { closeReadiness, fixtureGrid, leagueErrorMessage, lineupGroups, movePerson, publishSummary, unplayedWarning } from '@/features/league/leagueLogic';

describe('league lineup', () => {
  it('cuts the ordered lineup into groups of four with a leftover', () => {
    expect(lineupGroups(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'])).toEqual({ groups: [['a', 'b', 'c', 'd'], ['e', 'f', 'g', 'h']], leftover: ['i', 'j'] });
    expect(lineupGroups(['a', 'b', 'c'])).toEqual({ groups: [], leftover: ['a', 'b', 'c'] });
    expect(lineupGroups([])).toEqual({ groups: [], leftover: [] });
  });

  it('moves a person up or down and ignores moves off the ends', () => {
    expect(movePerson(['a', 'b', 'c'], 2, -1)).toEqual(['a', 'c', 'b']);
    expect(movePerson(['a', 'b', 'c'], 0, -1)).toEqual(['a', 'b', 'c']);
    expect(movePerson(['a', 'b', 'c'], 2, 1)).toEqual(['a', 'b', 'c']);
  });
});

describe('league refusals', () => {
  const problem = (status: number, code: string, extra: Record<string, unknown> = {}) => new ApiError(status, { status, title: code, code, ...extra });

  it('a stale counter asks to check the table and close again', () => {
    expect(leagueErrorMessage(problem(409, 'STALE_COUNTER', { counter: 5 }))).toBe('A result just changed. Check the table and close again.');
  });

  it('NOT_PRESENT names the people', () => {
    const names: Record<string, string> = { p4: 'Dee Test' };
    expect(leagueErrorMessage(problem(409, 'NOT_PRESENT', { personIds: ['p4'] }), (id) => names[id] ?? id)).toBe('Not checked in today: Dee Test.');
  });

  it('other refusals use the server detail', () => {
    expect(leagueErrorMessage(problem(409, 'NOT_A_LEAGUE', { detail: 'The session is closed.' }))).toBe('The session is closed.');
  });
});

describe('league fixtures and close', () => {
  const f = (group: number, round: number, status: string, courtId?: string) => ({ group, round, status, ...(courtId ? { courtId } : {}) });

  it('lays fixtures out with groups as rows and rounds as columns', () => {
    const grid = fixtureGrid([f(2, 1, 'ready'), f(1, 2, 'ready'), f(1, 1, 'completed')]);
    expect(grid.rounds).toEqual([1, 2]);
    expect(grid.rows.map((r) => r.group)).toEqual([1, 2]);
    expect(grid.rows[0].cells.map((c) => c?.status)).toEqual(['completed', 'ready']);
    expect(grid.rows[1].cells[1]).toBeNull();
  });

  it('blocks close on courts with a fixture in progress and counts unplayed fixtures', () => {
    expect(closeReadiness([f(1, 1, 'in_progress', 'c1'), f(1, 2, 'ready', 'c2'), f(1, 3, 'completed', 'c1')])).toEqual({ blockingCourts: ['c1'], unplayed: 1 });
    expect(closeReadiness([f(1, 1, 'walkover'), f(1, 2, 'cancelled')])).toEqual({ blockingCourts: [], unplayed: 0 });
  });

  it('words the unplayed warning', () => {
    expect(unplayedWarning(0)).toBe('');
    expect(unplayedWarning(1)).toBe('1 fixture was not played and counts for nobody.');
    expect(unplayedWarning(3)).toBe('3 fixtures were not played and count for nobody.');
  });
});

describe('league 5c refusals', () => {
  const problem = (status: number, code: string, extra: Record<string, unknown> = {}) => new ApiError(status, { status, title: code, code, ...extra });

  it('words a re-lock that changes a started fixture and an incomplete fixture with names', () => {
    expect(leagueErrorMessage(problem(409, 'FIXTURE_STARTED', { fixtureKeys: ['s-G1-R2'] }))).toContain('already started');
    expect(leagueErrorMessage(problem(409, 'FIXTURE_INCOMPLETE', { personIds: ['p4'] }), (id) => (id === 'p4' ? 'Dee Test' : id))).toBe('Not playable: Dee Test withdrew or is absent today.');
  });
});

describe('league fixtures publish (spec 05 5a-2b)', () => {
  it('says how many fixtures went onto courts and how many did not fit', () => {
    expect(publishSummary(3, 0)).toBe('3 fixtures are on the courts.');
    expect(publishSummary(1, 0)).toBe('1 fixture is on the courts.');
    expect(publishSummary(6, 2)).toBe("4 of 6 fixtures are on the courts. 2 did not fit in the league's court time.");
    expect(publishSummary(0, 0)).toBe('No fixtures: the lineup needs four people.');
  });
});
