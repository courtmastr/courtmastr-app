// One state per court card (spec 02 section 4.2), shared by Match Control and the Courts screen (spec 06 6b).
import type { Court, Match } from '@/types';

export type CourtBandState = 'closed' | 'live' | 'ready' | 'called' | 'free';

/** A band down the left edge plus a text label; colour is never the only signal. */
export const COURT_BAND: Record<CourtBandState, { label: string; color: string }> = {
  closed: { label: 'CLOSED', color: 'warning' },
  live: { label: 'LIVE', color: 'success' },
  ready: { label: 'READY', color: 'info' },
  called: { label: 'CALLED', color: '#b45309' },
  free: { label: 'FREE', color: 'default' },
};

export const courtBandState = (court: Pick<Court, 'status'>, match?: Pick<Match, 'status'> | null, onDeckMatch?: unknown): CourtBandState => {
  if (court.status === 'maintenance') return 'closed';
  // Match presence is the source of truth: court.status can lag behind.
  if (match) return match.status === 'in_progress' ? 'live' : 'ready';
  if (onDeckMatch) return 'called';
  return 'free';
};

/** The earliest planned match for a court among the waiting ones, or null. */
export const nextPlannedMatch = (waiting: readonly Match[], courtId: string): Match | null =>
  waiting
    .filter((m) => m.plannedCourtId === courtId && m.plannedStartAt)
    .reduce<Match | null>((best, m) => (!best || (m.plannedStartAt as Date) < (best.plannedStartAt as Date) ? m : best), null);

/** Court ids after moving the one at `from` by `step` places (keyboard and button alternative to dragging). */
export const movedCourtIds = (ids: readonly string[], from: number, step: -1 | 1): string[] => {
  const to = from + step;
  if (from < 0 || to < 0 || to >= ids.length) return [...ids];
  const next = [...ids];
  [next[from], next[to]] = [next[to]!, next[from]!];
  return next;
};
