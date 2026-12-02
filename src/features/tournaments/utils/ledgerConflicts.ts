// Planner moves (spec 03 PR 3c): turns a refused ledger command (409 with `conflicts[]`) into sentences that name the
// rule, the people or court, and the conflicting slot. Another holder's match is never named; only its holder.
import { isApiError } from '@/services/api';
import { formatExportTime } from '@/features/tournaments/utils/scheduleExport';
import type { VenueDay } from '@/features/tournaments/utils/venueDayGrid';

interface LedgerConflictView {
  matchId: string;
  code: string;
  conflictingMatchId: string | null;
  courtId: string | null;
  personId: string | null;
  holderName?: string;
  overridable: boolean;
}

export interface LedgerRefusal {
  lines: string[];
  /** Every conflict is rest time, which an organizer may override with a reason. */
  canMoveAnyway: boolean;
}

export interface ConflictNames {
  court: (courtId: string | null) => string;
  match: (matchId: string) => string;
}

const conflictsOf = (error: unknown): LedgerConflictView[] => {
  if (!isApiError(error) || error.status !== 409) return [];
  const list = (error.problem as { conflicts?: unknown } | undefined)?.conflicts;
  return Array.isArray(list) ? list.filter((c): c is LedgerConflictView => typeof c === 'object' && c !== null && typeof (c as LedgerConflictView).code === 'string') : [];
};

/** The refusal in plain words, or null when the error is not a ledger conflict. */
export const ledgerRefusal = (error: unknown, day: VenueDay, names: ConflictNames): LedgerRefusal | null => {
  const conflicts = conflictsOf(error);
  if (conflicts.length === 0) return null;

  const slotText = (matchId: string | null): string => {
    if (!matchId) return 'another match';
    const slot = day.slots.find((s) => s.matchId === matchId);
    const label = names.match(matchId);
    return slot ? `${label} (${formatExportTime(new Date(slot.startAt))} to ${formatExportTime(new Date(slot.endAt))})` : label;
  };
  const person = (personId: string | null): string =>
    day.slots.flatMap((s) => s.people).find((p) => p.personId === personId)?.name ?? 'A player';

  const sentence = (c: LedgerConflictView): string => {
    switch (c.code) {
      case 'COURT_OVERLAP':
        return c.holderName ? `${names.court(c.courtId)} is held by ${c.holderName} at that time.` : `${names.court(c.courtId)} is taken by ${slotText(c.conflictingMatchId)}.`;
      case 'PLAYER_OVERLAP':
        return c.conflictingMatchId ? `${person(c.personId)} is already playing ${slotText(c.conflictingMatchId)}.` : `${person(c.personId)} plays in another event at that time.`;
      case 'PLAYER_REST':
        return c.conflictingMatchId ? `${person(c.personId)} would not get the minimum rest around ${slotText(c.conflictingMatchId)}.` : `${person(c.personId)} would not get the minimum rest around a match in another event.`;
      case 'OUTSIDE_WINDOW':
        return `${names.court(c.courtId)} is outside the tournament's court time for this day.`;
      case 'SCHEDULE_ASSIGNMENT_LOCKED':
        return `${names.match(c.conflictingMatchId ?? c.matchId)} is locked or published. Unlock or unpublish it first.`;
      default:
        return 'The move breaks a schedule rule.';
    }
  };

  return {
    lines: conflicts.map(sentence),
    canMoveAnyway: conflicts.every((c) => c.code === 'PLAYER_REST' && c.overridable),
  };
};

/** A refused court-window change in plain words, or null when it is not one. */
export const windowRefusal = (error: unknown, courtName: (courtId: string | null) => string): string | null => {
  if (!isApiError(error) || error.status !== 409) return null;
  const problem = (error.problem ?? {}) as { holderName?: unknown; courtId?: unknown; until?: unknown; matchIds?: unknown };
  if (error.code === 'COURT_WINDOW_CONFLICT') {
    const court = courtName(typeof problem.courtId === 'string' ? problem.courtId : null);
    const holder = typeof problem.holderName === 'string' ? problem.holderName : 'someone else';
    const until = typeof problem.until === 'string' ? ` until ${formatExportTime(new Date(problem.until))}` : '';
    return `${court} is held by ${holder}${until}.`;
  }
  if (error.code === 'OUTSIDE_WINDOW') {
    const n = Array.isArray(problem.matchIds) ? problem.matchIds.length : 0;
    return n === 1 ? '1 planned match is in this time. Move it first.' : `${n || 'Some'} planned matches are in this time. Move them first.`;
  }
  return null;
};
