// Groups a player's matches for the Today card and the Matches list.
import type { MyMatch } from '../services/mobileEndpoints';

const ACTIVE = new Set(['scheduled', 'ready', 'in_progress']);

const startOf = (m: MyMatch): number => {
  const t = Date.parse(m.estimatedStartAt ?? m.plannedStartAt ?? '');
  return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t;
};

/** Live first, then the court-assigned match, then the called (on deck) one, then the earliest planned one. */
export const nextMatch = (matches: readonly MyMatch[]): MyMatch | null => {
  const active = matches.filter((m) => ACTIVE.has(m.status));
  if (active.length === 0) return null;
  const rank = (m: MyMatch): number => (m.status === 'in_progress' ? 0 : m.courtId ? 1 : m.calledCourtId ? 2 : 3);
  return [...active].sort((a, b) => rank(a) - rank(b) || startOf(a) - startOf(b) || (a.queuePosition ?? 999) - (b.queuePosition ?? 999))[0];
};

export interface DayGroup {
  readonly key: string;
  readonly label: string;
  readonly matches: MyMatch[];
}

const dayKey = (iso: string | null | undefined): string => {
  if (!iso) return 'unscheduled';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'unscheduled';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** Matches grouped by local day, upcoming days first; matches with no time come last as "Time to be set". */
export const groupByDay = (matches: readonly MyMatch[], now: Date = new Date()): DayGroup[] => {
  const today = dayKey(now.toISOString());
  const tomorrow = dayKey(new Date(now.getTime() + 86_400_000).toISOString());
  const groups = new Map<string, MyMatch[]>();
  for (const m of matches) {
    const key = dayKey(m.estimatedStartAt ?? m.plannedStartAt);
    groups.set(key, [...(groups.get(key) ?? []), m]);
  }
  const label = (key: string): string => {
    if (key === 'unscheduled') return 'Time to be set';
    if (key === today) return 'Today';
    if (key === tomorrow) return 'Tomorrow';
    const [y, mo, d] = key.split('-').map(Number);
    return new Date(y, mo - 1, d).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  };
  return [...groups.entries()]
    .sort(([a], [b]) => (a === 'unscheduled' ? 1 : b === 'unscheduled' ? -1 : a.localeCompare(b)))
    .map(([key, list]) => ({ key, label: label(key), matches: [...list].sort((x, y) => startOf(x) - startOf(y)) }));
};

/** The player may try self check-in: an upcoming match and not checked in yet. The server enforces the window. */
export const canCheckIn = (m: MyMatch): boolean => (m.status === 'scheduled' || m.status === 'ready') && m.checkedIn !== true;

/**
 * The card's first line. A match called to a court and not started reads "On deck, Court 1" (spec 02 section 4.6);
 * when the call is withdrawn the match returns to its waiting text. `plannedTime` is the formatted published time.
 */
export const matchHeadline = (m: MyMatch, plannedTime: string | null): string => {
  if (m.status === 'in_progress') return `Live on ${m.courtName ?? 'court'}`;
  if (m.courtName && m.status === 'ready') return `Go to ${m.courtName}`;
  if (m.status === 'completed' || m.status === 'walkover') return m.won === true ? 'Won' : m.won === false ? 'Lost' : 'Final';
  if (m.calledCourtId && (m.status === 'scheduled' || m.status === 'ready')) {
    const court = m.calledCourtName ?? m.courtName;
    return court ? `On deck, ${court}` : 'On deck, get ready';
  }
  return plannedTime ? `Planned ${plannedTime}` : 'Time to be set';
};

export const STATUS_LABEL: Record<MyMatch['status'], string> = {
  scheduled: 'Scheduled',
  ready: 'Ready',
  in_progress: 'Live',
  completed: 'Final',
  walkover: 'Walkover',
  cancelled: 'Cancelled',
};

/** At most this many tournaments get a live connection at once (spec 01 section 7). */
export const LIVE_TOURNAMENT_LIMIT = 3;

/** Tournaments with live scores where the player still has a match to play: `{tournamentId: slug}`, at most three. */
export const liveTournaments = (matches: readonly MyMatch[]): Map<string, string> => {
  const out = new Map<string, string>();
  for (const m of matches) {
    if (out.size >= LIVE_TOURNAMENT_LIMIT) break;
    if (m.liveScores && m.tournamentSlug && ACTIVE.has(m.status)) out.set(m.tournamentId, m.tournamentSlug);
  }
  return out;
};
