// Match winner determination. Moved from src/stores/matches.ts (ADR-001 E4).
import type { GameScore, ScoringConfig } from './types';
import { getGamesNeeded, validateCompletedGameScore } from './validation';

export interface GameWinCounts {
  p1Wins: number;
  p2Wins: number;
}

export interface MatchWinnerResult {
  isComplete: boolean;
  winnerId?: string;
}

export interface PendingGameCompletion {
  canComplete: boolean;
  winnerId?: string;
}

/** Counts completed games won by each participant. */
export function countWins(
  games: GameScore[],
  participant1Id: string,
  participant2Id: string
): GameWinCounts {
  let p1Wins = 0;
  let p2Wins = 0;
  for (const game of games) {
    if (!game.isComplete) continue;
    if (game.winnerId === participant1Id) p1Wins++;
    else if (game.winnerId === participant2Id) p2Wins++;
  }
  return { p1Wins, p2Wins };
}

/** A match is complete once one side has won ceil(gamesPerMatch / 2) games. */
export function determineWinner(
  games: GameScore[],
  participant1Id: string,
  participant2Id: string,
  config: ScoringConfig
): MatchWinnerResult {
  const gamesNeeded = getGamesNeeded(config);
  const { p1Wins, p2Wins } = countWins(games, participant1Id, participant2Id);

  if (p1Wins >= gamesNeeded) return { isComplete: true, winnerId: participant1Id };
  if (p2Wins >= gamesNeeded) return { isComplete: true, winnerId: participant2Id };
  return { isComplete: false };
}

/** Whether an in-progress game's current score is a valid finished game, and who won it. */
export function getPendingGameCompletion(
  game: GameScore,
  participant1Id: string,
  participant2Id: string,
  config: ScoringConfig
): PendingGameCompletion {
  if (game.isComplete) {
    return { canComplete: false };
  }

  const validation = validateCompletedGameScore(game.score1, game.score2, config);
  if (!validation.isValid) {
    return { canComplete: false };
  }

  return {
    canComplete: true,
    winnerId: game.score1 > game.score2 ? participant1Id : participant2Id,
  };
}
