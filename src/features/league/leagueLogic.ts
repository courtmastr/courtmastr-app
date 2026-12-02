// Pure rules behind the league staff screens (spec 05, 5b): lineup groups of four, and the words for a refusal.
import { isApiError } from '@/services/api';

export interface LineupGroups {
  /** Complete groups of four, in lineup order: each plays AB-CD, AC-BD and AD-BC. */
  readonly groups: string[][];
  /** People left over (fewer than four): no fixtures this session. */
  readonly leftover: string[];
}

/** Cuts the ordered lineup into groups of four, as the server does when it publishes fixtures. */
export const lineupGroups = (personIds: readonly string[]): LineupGroups => {
  const full = Math.floor(personIds.length / 4);
  const groups = Array.from({ length: full }, (_, g) => personIds.slice(g * 4, g * 4 + 4));
  return { groups, leftover: personIds.slice(full * 4) };
};

/** Moves one person up or down the ordered lineup (drag fallback for keyboards and phones). */
export const movePerson = (personIds: readonly string[], index: number, by: -1 | 1): string[] => {
  const target = index + by;
  if (index < 0 || index >= personIds.length || target < 0 || target >= personIds.length) return [...personIds];
  const next = [...personIds];
  [next[index], next[target]] = [next[target], next[index]];
  return next;
};

const extension = (err: unknown, key: string): unknown => (isApiError(err) ? (err.problem as Record<string, unknown> | undefined)?.[key] : undefined);

/** The text a refused lock, close or reopen shows. NOT_PRESENT names the people; STALE_COUNTER asks to check again. */
export const leagueErrorMessage = (err: unknown, nameOf: (personId: string) => string = (id) => id): string => {
  if (!isApiError(err)) return 'Something went wrong. Try again.';
  const ids = extension(err, 'personIds');
  const names = Array.isArray(ids) ? ids.map((id) => nameOf(String(id))).join(', ') : '';
  switch (err.code) {
    case 'STALE_COUNTER':
      return 'A result just changed. Check the table and close again.';
    case 'NOT_PRESENT':
      return names ? `Not checked in today: ${names}.` : 'Someone in the lineup is not checked in today.';
    case 'DUPLICATE_PERSON':
      return names ? `In the lineup twice: ${names}.` : 'Someone is in the lineup twice.';
    case 'FIXTURES_IN_PLAY':
      return 'A fixture is called, on court or in progress. Finish or undo it before closing.';
    case 'FIXTURE_STARTED':
      return 'This lineup changes the pairs of a fixture that has already started. Keep those four together in the same order.';
    case 'FIXTURE_INCOMPLETE':
      return names ? `Not playable: ${names} withdrew or is absent today.` : 'Someone in this fixture withdrew or is absent today.';
    case 'LINEUP_NOT_LOCKED':
      return 'Lock the lineup first.';
    case 'SESSION_CLOSED':
      return 'This session is closed. Reopen it to change it.';
    case 'VERSION_CONFLICT':
      return 'The session changed. It has been reloaded; check it and try again.';
    default:
      return err.userMessage;
  }
};

export interface FixtureLike {
  readonly group: number;
  readonly round: number;
  readonly status: string;
  readonly courtId?: string;
  readonly incomplete?: boolean;
}

/** Fixtures as a grid: groups as rows, rounds as columns (missing cells are null). */
export const fixtureGrid = <F extends FixtureLike>(fixtures: readonly F[]): { rounds: number[]; rows: { group: number; cells: (F | null)[] }[] } => {
  const rounds = [...new Set(fixtures.map((f) => f.round))].sort((a, b) => a - b);
  const groups = [...new Set(fixtures.map((f) => f.group))].sort((a, b) => a - b);
  return {
    rounds,
    rows: groups.map((group) => ({ group, cells: rounds.map((round) => fixtures.find((f) => f.group === group && f.round === round) ?? null) })),
  };
};

const FINAL = new Set(['completed', 'walkover', 'cancelled']);

/**
 * In play blocks close (decision 12a). The page sees in progress only: a planned court and an actual one look the
 * same here, so a called or assigned fixture is caught by the server's FIXTURES_IN_PLAY answer instead.
 */
export const isInPlay = (f: FixtureLike): boolean => f.status === 'in_progress';

/** What the close panel needs: courts blocking close, and fixtures that will count for nobody. */
export const closeReadiness = (fixtures: readonly FixtureLike[]): { blockingCourts: string[]; unplayed: number } => ({
  blockingCourts: [...new Set(fixtures.filter(isInPlay).map((f) => f.courtId ?? 'no court'))],
  unplayed: fixtures.filter((f) => !FINAL.has(f.status) && !isInPlay(f)).length,
  // Incomplete ones (5c) are among the unplayed: someone withdrew, so they count for nobody either way.
});

/** "3 fixtures were not played and count for nobody", or '' when all were played. */
export const unplayedWarning = (count: number): string =>
  count === 0 ? '' : `${count} ${count === 1 ? 'fixture was' : 'fixtures were'} not played and ${count === 1 ? 'counts' : 'count'} for nobody.`;

/** What a publish did: fixtures on the courts, and those that did not fit in the league's court time. */
export const publishSummary = (fixtures: number, unscheduled: number): string => {
  if (fixtures === 0) return 'No fixtures: the lineup needs four people.';
  if (unscheduled === 0) return fixtures === 1 ? '1 fixture is on the courts.' : `${fixtures} fixtures are on the courts.`;
  return `${fixtures - unscheduled} of ${fixtures} fixtures are on the courts. ${unscheduled} did not fit in the league's court time.`;
};
