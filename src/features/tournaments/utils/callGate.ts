// One "can call" answer for the court cards, the call picker and the queue (redesign PR 4): a waiting match is callable
// when the server reports no blocker and the page's own gates (a published time, check-in) pass. When none is, the
// cards show the same reason the queue shows.
import type { Match } from '@/types';
import type { WaitingEntry } from '@/features/tournaments/composables/useCourtBoard';

export interface CallGate {
  callable: WaitingEntry[];
  /** Empty when a match can be called. */
  blockedReason: string;
}

export const NO_MATCH_WAITING = 'No match is waiting';
export const WAITING_BLOCKED = 'Waiting matches are blocked. See the queue.';

export const callGate = (
  waiting: readonly WaitingEntry[],
  passesPageGates: (match: Match) => boolean,
  pageReason: (match: Match) => string,
): CallGate => {
  const callable = waiting.filter((w) => w.blockers.length === 0 && passesPageGates(w.match));
  if (callable.length > 0) return { callable, blockedReason: '' };
  if (waiting.length === 0) return { callable, blockedReason: NO_MATCH_WAITING };
  const reasons = new Set(waiting.map((w) => pageReason(w.match)));
  const only = reasons.size === 1 ? [...reasons][0] : '';
  return { callable, blockedReason: only || WAITING_BLOCKED };
};
