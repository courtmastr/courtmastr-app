// Redesign PR 4: the court cards, the call picker and the queue agree on which waiting matches can be called.
import { describe, expect, it } from 'vitest';
import type { Match } from '@/types';
import type { WaitingEntry } from '@/features/tournaments/composables/useCourtBoard';
import { callGate, NO_MATCH_WAITING, WAITING_BLOCKED } from '@/features/tournaments/utils/callGate';

const entry = (id: string, blockers: number): WaitingEntry => ({
  match: { id } as Match,
  blockers: Array.from({ length: blockers }, () => ({ code: 'NOT_CHECKED_IN' })),
} as unknown as WaitingEntry);

const published = new Set(['m1']);
const passes = (match: Match): boolean => published.has(match.id);
const reason = (match: Match): string => (published.has(match.id) ? '' : 'Needs a published time');

describe('callGate', () => {
  it('offers only matches with no server blocker and no page gate', () => {
    const gate = callGate([entry('m1', 0), entry('m2', 0), entry('m3', 1)], passes, reason);
    expect(gate.callable.map((w) => w.match.id)).toEqual(['m1']);
    expect(gate.blockedReason).toBe('');
  });

  it('an unpublished match cannot be called and the card gets the queue reason', () => {
    const gate = callGate([entry('m2', 0), entry('m4', 0)], passes, reason);
    expect(gate.callable).toEqual([]);
    expect(gate.blockedReason).toBe('Needs a published time');
  });

  it('says so when nothing is waiting, and points at the queue when the reasons differ', () => {
    expect(callGate([], passes, reason).blockedReason).toBe(NO_MATCH_WAITING);
    expect(callGate([entry('m1', 1), entry('m2', 0)], passes, reason).blockedReason).toBe(WAITING_BLOCKED);
    expect(callGate([entry('m1', 2)], passes, reason).blockedReason).toBe(WAITING_BLOCKED);
  });
});
