// Spec 05 5c: re-lock. Unlock opens a locked lineup; the next lock may not change the pairs of a started fixture.
import { describe, expect, it } from 'vitest';
import { checkRelock, openSession, unlockLineup, type LeagueSession } from '../src';

const locked: LeagueSession = { ...openSession('s1'), state: 'locked', lineup: ['ana', 'ben', 'cal', 'dee'] };

describe('league re-lock', () => {
  it('unlocks a locked lineup and keeps it for the next lock; refuses open and closed sessions', () => {
    expect(unlockLineup(locked)).toEqual({ ok: true, session: { ...locked, state: 'open' } });
    expect(unlockLineup(openSession('s1'))).toEqual({ ok: false, code: 'LINEUP_NOT_LOCKED' });
    expect(unlockLineup({ ...locked, state: 'closed' })).toEqual({ ok: false, code: 'SESSION_CLOSED' });
  });

  it('allows a new lineup that keeps the started fixtures pairs, refuses one that changes them', () => {
    const before = ['ana', 'ben', 'cal', 'dee', 'eli', 'fay', 'gus', 'hal'];
    // Group 2 swaps within pairs (fe hg keeps every pairing); a ninth person is left over.
    expect(checkRelock('s1', before, ['ana', 'ben', 'cal', 'dee', 'fay', 'eli', 'hal', 'gus', 'ivy'], [{ group: 1, round: 2 }, { group: 2, round: 1 }])).toEqual({ ok: true });
    expect(checkRelock('s1', before, ['ana', 'ben', 'cal', 'dee', 'fay', 'gus', 'eli', 'hal'], [{ group: 2, round: 2 }])).toEqual({ ok: false, code: 'FIXTURE_STARTED', fixtureIds: ['s1#G2#R2'] });
    // Someone in a started fixture's group leaves: that fixture would change.
    expect(checkRelock('s1', before, ['ana', 'ben', 'cal', 'dee', 'eli', 'fay', 'gus'], [{ group: 2, round: 3 }])).toEqual({ ok: false, code: 'FIXTURE_STARTED', fixtureIds: ['s1#G2#R3'] });
    expect(checkRelock('s1', before, ['ana', 'ben', 'cal', 'dee'], [])).toEqual({ ok: true });
  });
});
