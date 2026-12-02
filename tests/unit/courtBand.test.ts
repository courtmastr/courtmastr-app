import { describe, expect, it } from 'vitest';
import { courtBandState, movedCourtIds, nextPlannedMatch } from '@/features/tournaments/utils/courtBand';
import type { Match } from '@/types';

const planned = (id: string, courtId: string, at: string): Match => ({ id, plannedCourtId: courtId, plannedStartAt: new Date(at) }) as Match;

describe('courtBand', () => {
  it('picks one state per court: closed, live, ready, called, free', () => {
    expect(courtBandState({ status: 'maintenance' }, { status: 'in_progress' })).toBe('closed');
    expect(courtBandState({ status: 'in_use' }, { status: 'in_progress' })).toBe('live');
    expect(courtBandState({ status: 'in_use' }, { status: 'ready' })).toBe('ready');
    expect(courtBandState({ status: 'available' }, null, { id: 'm' })).toBe('called');
    expect(courtBandState({ status: 'available' })).toBe('free');
  });

  it('finds the earliest planned match for a court', () => {
    const waiting = [planned('a', 'c1', '2026-12-05T19:00:00Z'), planned('b', 'c1', '2026-12-05T18:00:00Z'), planned('c', 'c2', '2026-12-05T17:00:00Z')];
    expect(nextPlannedMatch(waiting, 'c1')?.id).toBe('b');
    expect(nextPlannedMatch(waiting, 'c3')).toBeNull();
  });

  it('moves a court one place and leaves the ends alone', () => {
    expect(movedCourtIds(['a', 'b', 'c'], 0, 1)).toEqual(['b', 'a', 'c']);
    expect(movedCourtIds(['a', 'b', 'c'], 2, -1)).toEqual(['a', 'c', 'b']);
    expect(movedCourtIds(['a', 'b', 'c'], 0, -1)).toEqual(['a', 'b', 'c']);
  });
});
