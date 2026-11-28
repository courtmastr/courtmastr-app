// Server-side scoring command rules (ADR-001 E6, ARCH-03): every score the API accepts goes through these, for
// staff and volunteer scorekeepers alike.
import { determineWinner, getPendingGameCompletion } from './matchResult';
import type { GameScore, ScoringConfig } from './types';
import { describeGameScoreProblem, validateCompletedGameScore } from './validation';

export interface GameScoreInput {
  gameNumber: number;
  score1: number;
  score2: number;
}

export type ScoreSide = 'participant1' | 'participant2';

export interface FinalizedScores {
  games: GameScore[];
  /** The match winner (registration id) when the games decide the match. */
  winnerId?: string;
  /** First problem found, when the games are not a valid sequence. */
  error?: { code: 'GAME_NUMBERING' | 'INVALID_GAME_SCORE' | 'GAMES_AFTER_DECIDED' | 'TOO_MANY_GAMES'; message: string };
}

/** The game a scorer is currently playing: the first incomplete one. */
export function currentGame(games: readonly GameScore[]): GameScore | undefined {
  return games.find((game) => !game.isComplete);
}

/** Whether a game's score would be accepted as final by completeGame. */
export function isGameCompletable(game: Pick<GameScore, 'score1' | 'score2' | 'isComplete'>, config: ScoringConfig): boolean {
  return !game.isComplete && validateCompletedGameScore(game.score1, game.score2, config).isValid;
}

/**
 * Point rules for one rally (DDB 5.3): a point never closes a game, but it may not take a game past a valid final
 * score (the scorer must confirm with completeGame first) and an undo may not go below zero.
 */
export function checkPoint(game: GameScore, side: ScoreSide, delta: 1 | -1, config: ScoringConfig): { ok: true } | { ok: false; code: 'SCORE_NEGATIVE' | 'GAME_COMPLETABLE' | 'SCORE_LIMIT'; message: string } {
  const current = side === 'participant1' ? game.score1 : game.score2;
  if (delta === -1) {
    return current > 0 ? { ok: true } : { ok: false, code: 'SCORE_NEGATIVE', message: 'There is no point to undo for this side.' };
  }
  if (isGameCompletable(game, config)) {
    return { ok: false, code: 'GAME_COMPLETABLE', message: 'The game is decided; complete the game (or undo) before scoring further.' };
  }
  const limit = config.maxPoints ?? Number.POSITIVE_INFINITY;
  if (current + 1 > Math.min(limit, 99)) return { ok: false, code: 'SCORE_LIMIT', message: `A game score cannot exceed ${Math.min(limit, 99)}.` };
  return { ok: true };
}

/**
 * Completion and winners are computed on the server from the scoring config: every game except an in-progress last
 * one must be a valid final score, numbered 1..n, with nothing after the deciding game.
 */
export function finalizeGameScores(
  inputs: readonly GameScoreInput[],
  participant1Id: string,
  participant2Id: string,
  config: ScoringConfig,
  options: { allowTrailingIncomplete: boolean } = { allowTrailingIncomplete: false },
): FinalizedScores {
  const sorted = [...inputs].sort((a, b) => a.gameNumber - b.gameNumber);
  const games: GameScore[] = [];
  if (sorted.length > config.gamesPerMatch) {
    return { games, error: { code: 'TOO_MANY_GAMES', message: `This match is best of ${config.gamesPerMatch}.` } };
  }
  for (let index = 0; index < sorted.length; index++) {
    const input = sorted[index];
    if (input.gameNumber !== index + 1) {
      return { games, error: { code: 'GAME_NUMBERING', message: 'Games must be numbered 1, 2, 3 ... without gaps.' } };
    }
    if (determineWinner(games, participant1Id, participant2Id, config).isComplete) {
      return { games, error: { code: 'GAMES_AFTER_DECIDED', message: `Game ${input.gameNumber} was not needed: the match was already decided.` } };
    }
    const validation = validateCompletedGameScore(input.score1, input.score2, config);
    const isLast = index === sorted.length - 1;
    if (!validation.isValid) {
      if (isLast && options.allowTrailingIncomplete) {
        games.push({ gameNumber: input.gameNumber, score1: input.score1, score2: input.score2, isComplete: false });
        continue;
      }
      return { games, error: { code: 'INVALID_GAME_SCORE', message: describeGameScoreProblem(input.gameNumber, input.score1, input.score2, config) ?? `Game ${input.gameNumber}: ${validation.message ?? 'invalid score.'}` } };
    }
    games.push({
      gameNumber: input.gameNumber,
      score1: input.score1,
      score2: input.score2,
      isComplete: true,
      winnerId: input.score1 > input.score2 ? participant1Id : participant2Id,
    });
  }
  const result = determineWinner(games, participant1Id, participant2Id, config);
  return result.isComplete ? { games, winnerId: result.winnerId } : { games };
}

/** Closes the current game if its score is final; returns the updated games and the match winner if decided. */
export function completeCurrentGame(
  games: readonly GameScore[],
  participant1Id: string,
  participant2Id: string,
  config: ScoringConfig,
): { games: GameScore[]; gameWinnerId: string; matchWinnerId?: string } | null {
  const game = currentGame(games);
  if (!game) return null;
  const pending = getPendingGameCompletion(game, participant1Id, participant2Id, config);
  if (!pending.canComplete || !pending.winnerId) return null;
  const updated = games.map((g) => (g.gameNumber === game.gameNumber ? { ...g, isComplete: true, winnerId: pending.winnerId } : { ...g }));
  const decided = determineWinner(updated, participant1Id, participant2Id, config);
  return { games: updated, gameWinnerId: pending.winnerId, matchWinnerId: decided.isComplete ? decided.winnerId : undefined };
}

/** Games won by each side, as brackets-manager opponent scores. */
export function gamesWon(games: readonly GameScore[], participant1Id: string, participant2Id: string): { score1: number; score2: number } {
  let score1 = 0;
  let score2 = 0;
  for (const game of games) {
    if (!game.isComplete) continue;
    if (game.winnerId === participant1Id) score1++;
    else if (game.winnerId === participant2Id) score2++;
  }
  return { score1, score2 };
}

/** Display string such as "21-15, 19-21, 21-18" (completed and in-progress games with points). */
export function formatScoreLine(games: readonly GameScore[]): string {
  return games
    .filter((g) => g.isComplete || g.score1 > 0 || g.score2 > 0)
    .map((g) => `${g.score1}-${g.score2}`)
    .join(', ');
}

/** How a match ended early: a walkover (no play) or a retirement (one side stopped during play). */
export type EarlyEndOutcome = 'walkover' | 'retired';

/**
 * The result line shown everywhere (design review Item 5): "21-18, 11-9 ret." for a retirement (finished games and
 * the game in play), "W/O" for a walkover, otherwise the plain score line.
 */
export function formatResultLine(games: readonly GameScore[], outcome?: EarlyEndOutcome | null): string {
  if (outcome === 'walkover') return 'W/O';
  const line = formatScoreLine(games);
  if (outcome === 'retired') return line ? `${line} ret.` : 'ret.';
  return line;
}

/** Whether any point was scored in the match (a walkover is only possible before the first point). */
export function hasPlayStarted(games: readonly Pick<GameScore, 'score1' | 'score2' | 'isComplete'>[]): boolean {
  return games.some((g) => g.isComplete || g.score1 > 0 || g.score2 > 0);
}
