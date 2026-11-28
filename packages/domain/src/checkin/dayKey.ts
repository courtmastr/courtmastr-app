// Check-in day-key logic.
// formatCheckInDateKey moved from src/features/checkin/utils/checkInDateKey.ts (ADR-001 E4).
// formatDateKey / getTodayKey / getTodayWindowUTC / computeResetTargets are copies of
// functions/src/dailyCheckIn.ts: functions/ is a separately deployed CommonJS package and
// keeps its own copy until the AWS cutover (see packages/domain/README.md, known gaps).

/**
 * Default day boundary timezone. Per-tournament IANA timezones are decision O17 (DDB Q12);
 * until a tournament carries one, every caller uses this default, matching the backend.
 */
export const DEFAULT_CHECKIN_TIMEZONE = 'America/Chicago';

/**
 * Formats a Date as "YYYY-MM-DD" in the given IANA timezone (default America/Chicago).
 * Matches the backend `formatDateKey` in functions/src/dailyCheckIn.ts.
 */
export function formatCheckInDateKey(date: Date, timeZone: string = DEFAULT_CHECKIN_TIMEZONE): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone }).format(date);
}

export interface MatchForReset {
  participant1Id?: string;
  participant2Id?: string;
  plannedStartAt?: Date | null;
}

/**
 * Returns a YYYY-MM-DD date string for the given date in the given IANA timezone.
 * Uses the 'en-CA' locale which formats as YYYY-MM-DD natively.
 */
export function formatDateKey(date: Date, timezone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(date);
}

/**
 * Returns the YYYY-MM-DD key of `now` (default: the current time) in the given timezone.
 */
export function getTodayKey(timezone: string = DEFAULT_CHECKIN_TIMEZONE, now: Date = new Date()): string {
  return formatDateKey(now, timezone);
}

/**
 * Returns UTC Date objects for the start and end of the local calendar day
 * that contains `now` in the given timezone.
 *
 * Strategy: compute how many milliseconds into the local day `now` is (ignoring
 * sub-second precision), then subtract to reach local midnight.
 *
 * Known limitation: on DST transition days the computed window start can be off by
 * ±1 hour if `now` falls after a midnight-adjacent transition. For the scheduled
 * use case (function runs at 06:00 UTC ≈ 00:00–01:00 Chicago) this never occurs
 * because the function runs well before any US DST transition window.
 */
export function getTodayWindowUTC(
  now: Date,
  timezone: string
): { windowStart: Date; windowEnd: Date } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
    hour12: false,
  }).formatToParts(now);

  const localHour = parseInt(parts.find((p) => p.type === 'hour')?.value ?? '0', 10);
  const localMinute = parseInt(parts.find((p) => p.type === 'minute')?.value ?? '0', 10);
  const localSecond = parseInt(parts.find((p) => p.type === 'second')?.value ?? '0', 10);

  const msIntoLocalDay = (localHour * 3600 + localMinute * 60 + localSecond) * 1000;
  // Truncate sub-second component to land precisely on the second boundary.
  const windowStart = new Date(
    Math.floor((now.getTime() - msIntoLocalDay) / 1000) * 1000
  );
  const windowEnd = new Date(windowStart.getTime() + 24 * 60 * 60 * 1000);

  return { windowStart, windowEnd };
}

/**
 * Given a set of matches and registration statuses, returns the IDs of
 * registrations that should have their check-in status reset.
 *
 * A registration is reset when:
 *  - It has at least one match with plannedStartAt within [windowStart, windowEnd)
 *  - Its current status is 'checked_in' or 'no_show'
 */
export function computeResetTargets(params: {
  matches: MatchForReset[];
  registrationStatuses: Map<string, string>;
  windowStart: Date;
  windowEnd: Date;
}): string[] {
  const { matches, registrationStatuses, windowStart, windowEnd } = params;

  const idsWithMatchesInWindow = new Set<string>();
  for (const match of matches) {
    const t = match.plannedStartAt;
    if (!t) continue;
    if (t >= windowStart && t < windowEnd) {
      if (match.participant1Id) idsWithMatchesInWindow.add(match.participant1Id);
      if (match.participant2Id) idsWithMatchesInWindow.add(match.participant2Id);
    }
  }

  return [...idsWithMatchesInWindow].filter((id) => {
    const status = registrationStatuses.get(id);
    return status === 'checked_in' || status === 'no_show';
  });
}
