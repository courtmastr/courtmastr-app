// Readable text for an assignment blocker from the server (slice 2, spec 02 section 4.1). Names only, never ids.
import type { Schema } from '@/services/api';

export type AssignmentBlocker = Schema<'AssignmentBlocker'>;

const A_PLAYER = 'A player';
const A_COURT = 'Another court';
const THIS_COURT = 'This court';

/** HH:mm in the tournament timezone (24-hour). An unknown timezone falls back to the device zone. */
export const formatClock = (iso: string, timeZone?: string): string => {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const options: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
  try {
    return new Intl.DateTimeFormat('en-GB', { ...options, ...(timeZone ? { timeZone } : {}) }).format(date);
  } catch {
    return new Intl.DateTimeFormat('en-GB', options).format(date);
  }
};

/** One line per blocker, as floor staff should read it. */
export const blockerText = (blocker: AssignmentBlocker, timeZone?: string): string => {
  const person = blocker.personName?.trim() || A_PLAYER;
  switch (blocker.code) {
    case 'PLAYER_BUSY':
    case 'PERSON_ON_COURT':
      return `${person} is on ${blocker.courtName?.trim() || A_COURT.toLowerCase()}`;
    case 'REST_TIME': {
      const until = blocker.nextFreeAt ? formatClock(blocker.nextFreeAt, timeZone) : '';
      return until ? `${person} is resting until ${until}` : `${person} is resting`;
    }
    case 'NOT_CHECKED_IN':
      return `${person} is not checked in`;
    case 'PARTICIPANT_MISSING':
      return 'Waiting for an opponent';
    case 'COURT_BUSY':
      return `${blocker.courtName?.trim() || THIS_COURT} is in use`;
    case 'COURT_MAINTENANCE':
      return `${blocker.courtName?.trim() || THIS_COURT} is closed`;
    case 'ON_DECK_TAKEN':
      return `${blocker.courtName?.trim() || THIS_COURT} already has a match on deck`;
    case 'WRONG_STATE':
    default:
      return 'This match cannot go on court now';
  }
};

/** True when no blocker may be lifted (anyone, organizer included). */
export const hasHardBlocker = (blockers: readonly AssignmentBlocker[]): boolean => blockers.some((b) => !b.soft);

/** True when every blocker is soft (rest, check-in): an organizer may override with a reason. */
export const onlySoftBlockers = (blockers: readonly AssignmentBlocker[]): boolean => blockers.length > 0 && blockers.every((b) => b.soft);

const isBlocker = (value: unknown): value is AssignmentBlocker =>
  typeof value === 'object' && value !== null && typeof (value as { code?: unknown }).code === 'string' && typeof (value as { soft?: unknown }).soft === 'boolean';

/** The `blockers` extension of a 409 problem body, when the server sent one. */
export const blockersOfProblem = (problem: unknown): AssignmentBlocker[] => {
  if (typeof problem !== 'object' || problem === null) return [];
  const list = (problem as { blockers?: unknown }).blockers;
  return Array.isArray(list) ? list.filter(isBlocker) : [];
};
