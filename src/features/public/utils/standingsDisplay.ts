// How the public Pools and Standings tabs show the snapshot's ranked rows (design review item 9). The order and
// the rank come from the snapshot (computed server-side by computeStandings); the client never re-sorts.
import type { MatchSnapshot, PlayerStanding, PoolSnapshot } from '@/types';

export interface RankedRow {
  readonly row: PlayerStanding;
  /** "1", or "=1" when the row is level with another on every tie-break. */
  readonly rankLabel: string;
  readonly shared: boolean;
}

/** Rows level on every criterion the ranking uses (match points, wins, game and point difference, games won). */
const levelKey = (r: PlayerStanding): string => [r.mp, r.wins, r.setWins - r.setLosses, r.pointsDiff, r.setWins].join('|');

/** The rows of one table in snapshot order, with "=" on ranks shared by rows level on every tie-break. */
export const rankRows = (rows: readonly PlayerStanding[]): RankedRow[] => {
  const counts = new Map<string, number>();
  for (const r of rows) counts.set(levelKey(r), (counts.get(levelKey(r)) ?? 0) + 1);
  const firstRank = new Map<string, number>();
  return rows.map((row) => {
    const key = levelKey(row);
    const shared = (counts.get(key) ?? 0) > 1;
    if (!firstRank.has(key)) firstRank.set(key, row.rank);
    const rank = shared ? (firstRank.get(key) ?? row.rank) : row.rank;
    return { row, rankLabel: shared ? `=${rank}` : String(rank), shared };
  });
};

/** True when some row of the table is level with another on every tie-break (shows the "=" footnote). */
export const hasSharedRank = (rows: readonly RankedRow[]): boolean => rows.some((r) => r.shared);

/** The snapshot rows of one pool, in snapshot order. */
export const poolRows = (standings: readonly PlayerStanding[], label: string): PlayerStanding[] =>
  standings.filter((r) => (r.poolLabel ?? '') === label);

/** A pool (or a whole division) still has matches to play: its ranks are provisional (CP-024). */
export const isInPlay = (matches: readonly Pick<MatchSnapshot, 'status'>[]): boolean => matches.some((m) => m.status !== 'completed');

/** Labels of the pools whose ranks are provisional; '' stands for a division without pools. */
export const provisionalLabels = (pools: readonly PoolSnapshot[], schedule: readonly Pick<MatchSnapshot, 'status'>[]): string[] => {
  const labels = pools.filter((p) => isInPlay(p.matches)).map((p) => p.label);
  if (pools.length === 0 && isInPlay(schedule)) labels.push('');
  return labels;
};

/** Knockout-only formats have no league table (design review item 9). */
export const isKnockoutOnly = (format: string | undefined): boolean => format === 'single_elimination' || format === 'double_elimination';

/** No result has been recorded yet: the tab shows a message, not a table of zeros. */
export const hasResults = (standings: readonly PlayerStanding[]): boolean => standings.some((r) => r.wins + r.losses > 0);
