// Pure score pad rules for the mobile app: what each half of the screen shows, whether a tap is allowed, and when
// to prompt for game point and change of ends. Rally rules come from @courtmastr/domain, the same code the API
// runs, so the pad refuses locally what the server would refuse (a refused queued point drops the rest of that
// match's queue).
import {
  checkPoint,
  countWins,
  currentGame,
  determineWinner,
  getPendingGameCompletion,
  type GameScore,
  type ScoringConfig,
} from '@courtmastr/domain';

export type Side = 'participant1' | 'participant2';

export const BADMINTON_DEFAULT: ScoringConfig = { gamesPerMatch: 3, pointsToWin: 21, mustWinBy: 2, maxPoints: 30 };

/** The fields of an API match the pad reads. */
export interface PadMatch {
  readonly id: string;
  readonly participant1Id?: string | null;
  readonly participant2Id?: string | null;
  readonly participant1Name?: string | null;
  readonly participant2Name?: string | null;
  readonly status: string;
  readonly scores: readonly GameScore[];
  readonly scoringConfig?: ScoringConfig | null;
  readonly courtName?: string | null;
  readonly categoryName?: string;
  readonly lastSeq?: number;
}

export interface PadHalf {
  readonly side: Side;
  readonly name: string;
  readonly points: number;
  readonly gamesWon: number;
}

export interface PadView {
  readonly left: PadHalf;
  readonly right: PadHalf;
  /** The game being played (1-based), or the last game when the match is over. */
  readonly gameNumber: number;
  readonly config: ScoringConfig;
  /** The current game's score is a valid final score: ask "Game to X?" before any more points. */
  readonly gameDecided: { readonly winner: Side; readonly winnerName: string; readonly score: string } | null;
  /** Closing the current game would also win the match. */
  readonly matchPoint: boolean;
  readonly finished: boolean;
  readonly completedGames: readonly GameScore[];
}

const sideIds = (match: PadMatch): { p1: string; p2: string } => ({ p1: match.participant1Id ?? 'participant1', p2: match.participant2Id ?? 'participant2' });

export const configOf = (match: PadMatch): ScoringConfig => match.scoringConfig ?? BADMINTON_DEFAULT;

export const nameOf = (match: PadMatch, side: Side): string =>
  (side === 'participant1' ? match.participant1Name : match.participant2Name)?.trim() || (side === 'participant1' ? 'Side A' : 'Side B');

const pointsOf = (game: GameScore | undefined, side: Side): number => (game ? (side === 'participant1' ? game.score1 : game.score2) : 0);

/** The view model of the pad. `swapped` puts participant2 on the left (after a change of ends). */
export const buildPadView = (match: PadMatch, swapped = false): PadView => {
  const config = configOf(match);
  const { p1, p2 } = sideIds(match);
  const games = [...match.scores];
  const game = currentGame(games);
  const shown = game ?? games[games.length - 1];
  const wins = countWins(games, p1, p2);
  const finished = match.status === 'completed' || match.status === 'walkover' || determineWinner(games, p1, p2, config).isComplete;

  let gameDecided: PadView['gameDecided'] = null;
  let matchPoint = false;
  if (game && !finished) {
    const pending = getPendingGameCompletion(game, p1, p2, config);
    if (pending.canComplete && pending.winnerId) {
      const winner: Side = pending.winnerId === p1 ? 'participant1' : 'participant2';
      const hi = Math.max(game.score1, game.score2);
      const lo = Math.min(game.score1, game.score2);
      gameDecided = { winner, winnerName: nameOf(match, winner), score: `${hi}-${lo}` };
      const closed = games.map((g) => (g.gameNumber === game.gameNumber ? { ...g, isComplete: true, winnerId: pending.winnerId } : g));
      matchPoint = determineWinner(closed, p1, p2, config).isComplete;
    }
  }

  const half = (side: Side): PadHalf => ({
    side,
    name: nameOf(match, side),
    points: pointsOf(shown, side),
    gamesWon: side === 'participant1' ? wins.p1Wins : wins.p2Wins,
  });
  const a = half('participant1');
  const b = half('participant2');
  return {
    left: swapped ? b : a,
    right: swapped ? a : b,
    gameNumber: shown?.gameNumber ?? 1,
    config,
    gameDecided,
    matchPoint,
    finished,
    completedGames: games.filter((g) => g.isComplete),
  };
};

export type TapCheck = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/** Whether a +1 or -1 on a side is allowed right now (same rules as the server's scorePoint). */
export const checkTap = (match: PadMatch, side: Side, delta: 1 | -1): TapCheck => {
  if (match.status === 'completed' || match.status === 'walkover' || match.status === 'cancelled') return { ok: false, reason: 'This match is over.' };
  if (match.status !== 'in_progress') return { ok: false, reason: 'Start the match first.' };
  const game = currentGame([...match.scores]);
  if (!game) return { ok: false, reason: 'No game in progress.' };
  const result = checkPoint(game, side, delta, configOf(match));
  return result.ok ? { ok: true } : { ok: false, reason: result.message };
};

/**
 * The change-of-ends interval in the deciding game: badminton swaps ends when the leader first reaches 11 in a
 * 21-point game (half the target, rounded up). Returns true on the tap that reaches it.
 */
export const reachedDecidingInterval = (before: PadMatch, after: PadMatch): boolean => {
  const config = configOf(after);
  const game = currentGame([...after.scores]);
  if (!game || game.gameNumber !== config.gamesPerMatch || config.gamesPerMatch === 1) return false;
  const prev = before.scores.find((g) => g.gameNumber === game.gameNumber);
  const mark = Math.ceil(config.pointsToWin / 2);
  const leadBefore = prev ? Math.max(prev.score1, prev.score2) : 0;
  return leadBefore < mark && Math.max(game.score1, game.score2) === mark;
};

/** "21-18, 19-21, 21-15" for the summary screen. */
export const scoreLine = (games: readonly GameScore[]): string =>
  games
    .filter((g) => g.isComplete || g.score1 > 0 || g.score2 > 0)
    .map((g) => `${g.score1}-${g.score2}`)
    .join(', ');

/**
 * The final line of a finished match, read from the winner's side (R-09: "30-29, 0-21, 21-3"), with "ret." after a
 * retirement (Item 5).
 */
export const resultLine = (games: readonly GameScore[], winner: Side | null, outcome?: string | null): string => {
  const line = games
    .filter((g) => g.isComplete || g.score1 > 0 || g.score2 > 0)
    .map((g) => (winner === 'participant2' ? `${g.score2}-${g.score1}` : `${g.score1}-${g.score2}`))
    .join(', ');
  return outcome === 'retired' && line ? `${line} ret.` : line;
};

/** The two players of a doubles side ("A. Lee / B. Tan"), or null for a singles name or a team name. */
export const partnersOf = (name: string): [string, string] | null => {
  const parts = name.split(/\s+\/\s+/);
  return parts.length === 2 ? [parts[0], parts[1]] : null;
};

/** "Right court" on an even score, "Left court" on an odd one. */
export const courtLabel = (court: 'right' | 'left'): string => (court === 'right' ? 'Right court' : 'Left court');
