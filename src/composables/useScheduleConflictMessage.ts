import { useMatchStore } from '@/stores/matches';
import { useMatchDisplay } from '@/composables/useMatchDisplay';
import { useParticipantResolver } from '@/composables/useParticipantResolver';
import { isApiError, isApiErrorWith } from '@/services/api';

interface ScheduleConflict {
  readonly matchId: string;
  readonly reason: string;
  readonly playerId?: string;
}

const conflictsOf = (error: unknown): ScheduleConflict[] => {
  if (!isApiErrorWith(error, { code: 'SCHEDULE_CONFLICT' })) return [];
  const list = (error.problem as { conflicts?: unknown } | undefined)?.conflicts;
  return Array.isArray(list) ? list.filter((c): c is ScheduleConflict => typeof c === 'object' && c !== null && typeof (c as ScheduleConflict).matchId === 'string') : [];
};

/** One toast-ready message for a failed schedule move: a SCHEDULE_CONFLICT names the player and the other match. */
export function useScheduleConflictMessage() {
  const matchStore = useMatchStore();
  const { getMatchWithContext } = useMatchDisplay();
  const { getPlayerName } = useParticipantResolver();

  const sentence = (conflict: ScheduleConflict): string => {
    const other = matchStore.matches.find((m) => m.id === conflict.matchId);
    const label = other ? getMatchWithContext(other) : 'another match';
    const player = getPlayerName(conflict.playerId) ?? 'A player';
    if (conflict.reason === 'PLAYER_OVERLAP') return `${player} is already playing ${label} at that time.`;
    if (conflict.reason === 'REST_TIME') return `${player} would not get the minimum rest around ${label}.`;
    return 'More matches would be planned at once than there are courts.';
  };

  const scheduleErrorMessage = (error: unknown, fallback: string): string => {
    const conflicts = conflictsOf(error);
    if (conflicts.length > 0) return `Cannot move the match: ${conflicts.map(sentence).join(' ')}`;
    return isApiError(error) ? `${fallback}: ${error.userMessage}` : fallback;
  };

  /**
   * The readable conflicts when an organizer may move anyway (resend with `force`): only REST_TIME and COURT_CAPACITY,
   * never PLAYER_OVERLAP (the server refuses to override that). null when the refusal cannot be overridden.
   */
  const overridableConflictMessage = (error: unknown): string | null => {
    const conflicts = conflictsOf(error);
    if (conflicts.length === 0 || conflicts.some((c) => c.reason === 'PLAYER_OVERLAP')) return null;
    return `This move breaks the schedule rules: ${conflicts.map(sentence).join(' ')}`;
  };

  return { scheduleErrorMessage, overridableConflictMessage };
}
