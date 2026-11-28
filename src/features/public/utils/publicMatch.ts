// Public read-model matches (PublicMatch) as the SPA Match the shared public views already render.
// A public match carries display names instead of registration ids, so participant ids stay unset and every name
// comes from participant1Name/participant2Name; the pool label stands in for the scope.
import type { PublicMatch } from '@/services/publicReadModels';
import type { PublicCourt } from '@/stores/publicTournament';
import type { Court, Match, MatchSnapshot, MatchStatus } from '@/types';

const statusOf = (status: PublicMatch['status']): MatchStatus =>
  status === 'in_progress' ? 'in_progress' : status === 'completed' ? 'completed' : 'scheduled';

const roundNumberOf = (label: string | undefined): number => {
  const digits = label ? /(\d+)/.exec(label)?.[1] : undefined;
  return digits ? Number(digits) : 0;
};

const dateOf = (value: string | undefined): Date | undefined => {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
};

/** The pool or round scope of a public match: `pool:<categoryId>:<label>`, or null for elimination matches. */
export const publicScopeKey = (match: Pick<PublicMatch, 'categoryId' | 'poolLabel'>): string | null =>
  match.poolLabel ? `pool:${match.categoryId ?? ''}:${match.poolLabel}` : null;

export const toDisplayMatch = (m: PublicMatch, tournamentId: string): Match => {
  const scores = (m.games ?? []).map((g) => ({
    gameNumber: g.gameNumber,
    score1: g.score1,
    score2: g.score2,
    isComplete: g.isComplete,
    ...(g.winnerId ? { winnerId: g.winnerId } : {}),
  }));
  const planned = dateOf(m.time);
  return {
    id: m.id,
    tournamentId,
    categoryId: m.categoryId ?? '',
    round: roundNumberOf(m.round),
    matchNumber: 0,
    bracketPosition: { bracket: 'winners', round: roundNumberOf(m.round), position: 0 },
    participant1Name: m.isTbd ? 'TBD' : m.player1,
    participant2Name: m.isTbd ? 'TBD' : m.player2,
    winnerId: m.winnerId,
    status: statusOf(m.status),
    courtId: m.courtId ?? undefined,
    courtName: m.court,
    plannedCourtId: m.courtId ?? null,
    plannedStartAt: planned,
    plannedEndAt: dateOf(m.endTime),
    scheduledTime: planned,
    scheduleStatus: planned ? 'published' : undefined,
    scores,
    categoryName: m.categoryName,
    score: m.score,
    version: m.version,
    createdAt: dateOf(m.updatedAt) ?? new Date(0),
    updatedAt: dateOf(m.updatedAt) ?? new Date(0),
  };
};

/** Games won by each side, from the completed games of a public match. */
export const gamesWon = (m: Pick<Match, 'scores'>): { p1: number; p2: number } => {
  let p1 = 0;
  let p2 = 0;
  for (const g of m.scores ?? []) {
    if (!g.isComplete) continue;
    if (g.score1 > g.score2) p1 += 1;
    else if (g.score2 > g.score1) p2 += 1;
  }
  return { p1, p2 };
};

/** A court of the public court board as the SPA Court the overlays render. */
export const toDisplayCourt = (c: PublicCourt, tournamentId: string): Court => ({
  id: c.id,
  tournamentId,
  name: c.name,
  number: c.number ?? 0,
  status: c.status,
  ...(c.currentMatch ? { currentMatchId: c.currentMatch.id } : {}),
  createdAt: new Date(0),
  updatedAt: new Date(0),
});

/** Games won by one side (1 or 2) of a public match. */
export const gamesWonBy = (m: Pick<Match, 'scores'>, side: 1 | 2): number => {
  const won = gamesWon(m);
  return side === 1 ? won.p1 : won.p2;
};

/**
 * A snapshot match with its winning side. `winnerId` is a registration id (AGENTS.md section 6) while the snapshot
 * carries display names, so the side is found by resolving the id through the public participant list
 * (participants.json maps registrationId to the same displayName the projector writes into player1/player2).
 */
export const withWinnerSide = (
  match: MatchSnapshot,
  nameOf: (registrationId: string | null | undefined) => string | null,
): MatchSnapshot => {
  const winner = nameOf(match.winnerId);
  if (!winner) return match;
  if (winner === match.player1) return { ...match, winnerSide: 1 };
  if (winner === match.player2) return { ...match, winnerSide: 2 };
  return match;
};

/** Game scores of a snapshot score line ("21-18, 11-9") as [side 1, side 2] pairs; unreadable games are skipped. */
export const scoreGames = (score: string | undefined): [number, number][] => {
  if (!score) return [];
  const games: [number, number][] = [];
  for (const part of score.split(/[,;]/)) {
    const [a, b] = part.split(/[–-]/).map((x) => Number.parseInt(x.trim(), 10));
    if (Number.isFinite(a) && Number.isFinite(b)) games.push([a, b]);
  }
  return games;
};

/**
 * How a finished match ended early, from its score line (Item 5): "ret." for a retirement ("21-18, 11-9 ret."),
 * "W/O" for a walkover, null for a match played out.
 */
export const earlyEndNote = (score: string | undefined): 'ret.' | 'W/O' | null => {
  const text = (score ?? '').trim();
  if (/\bret\.?$/i.test(text)) return 'ret.';
  if (/^w\/?o$/i.test(text)) return 'W/O';
  return null;
};

/** The status chip of a finished match: "Final", "Final · ret." or "Final · W/O" (Item 5). */
export const finalLabel = (score: string | undefined): string => {
  const note = earlyEndNote(score);
  return note ? `Final · ${note}` : 'Final';
};

/** The winning side of a finished match: the resolved winnerSide, else the side that won more games. */
export const winningSide = (m: Pick<MatchSnapshot, 'status' | 'winnerSide' | 'score'>): 1 | 2 | undefined => {
  if (m.winnerSide) return m.winnerSide;
  if (m.status !== 'completed') return undefined;
  let one = 0;
  let two = 0;
  for (const [a, b] of scoreGames(m.score)) {
    if (a > b) one += 1;
    else if (b > a) two += 1;
  }
  if (one === two) return undefined;
  return one > two ? 1 : 2;
};

/** A side whose player is not known yet (the projector writes "TBD"). */
export const isPlaceholderName = (name: string | undefined | null): boolean =>
  !name || name.trim() === '' || name.trim().toUpperCase() === 'TBD';

/** The display name of a side: "To be decided" for a placeholder. */
export const sideName = (name: string | undefined | null): string => (isPlaceholderName(name) ? 'To be decided' : String(name));

export const matchStatusLabel = (status: MatchSnapshot['status']): string =>
  status === 'in_progress' ? 'Live' : status === 'completed' ? 'Final' : 'Upcoming';

/**
 * "{A} versus {B}, {status}, {score}" for a match card or bracket box (design review item 7). `slotLabels` name the
 * sides whose player is not known yet ("Winner of QF2", item 8); a BYE reads "{A} versus Bye".
 */
export const matchAriaLabel = (
  m: Pick<MatchSnapshot, 'player1' | 'player2' | 'status' | 'score' | 'bye'>,
  slotLabels: Partial<Record<1 | 2, string>> = {},
): string => {
  const name = (side: 1 | 2): string => {
    const raw = side === 1 ? m.player1 : m.player2;
    return isPlaceholderName(raw) ? (slotLabels[side] ?? sideName(raw)) : sideName(raw);
  };
  if (m.bye) return `${name(1)} versus ${name(2)}`;
  const parts = [`${name(1)} versus ${name(2)}`, matchStatusLabel(m.status)];
  if (m.score) parts.push(m.score);
  return parts.join(', ');
};
