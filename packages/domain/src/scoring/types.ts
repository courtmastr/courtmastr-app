// Scoring and match primitives shared by the SPA, Cloud Functions and (later) Lambda.
// Moved from src/types/index.ts (ADR-001 E4); src/types re-exports these.

export type MatchStatus = 'scheduled' | 'ready' | 'in_progress' | 'completed' | 'walkover' | 'cancelled';

// Scoring Types
export interface GameScore {
  gameNumber: number;
  score1: number; // Participant 1 score
  score2: number; // Participant 2 score
  winnerId?: string;
  isComplete: boolean;
}

// Configurable scoring settings for tournament
export interface ScoringConfig {
  gamesPerMatch: number; // Best of 1, 3, or 5
  pointsToWin: number; // Points needed to win a game (e.g., 21, 15, 11)
  mustWinBy: number; // Win by margin (e.g., 2)
  maxPoints: number | null; // Cap on points (null = no cap)
}

// Default badminton config
export interface BadmintonMatchConfig {
  gamesPerMatch: 3; // Best of 3
  pointsToWin: 21;
  mustWinBy: 2;
  maxPoints: 30; // At 29-29, first to 30 wins
}

export const BADMINTON_CONFIG: BadmintonMatchConfig = {
  gamesPerMatch: 3,
  pointsToWin: 21,
  mustWinBy: 2,
  maxPoints: 30,
};

// Scoring presets
export const SCORING_PRESETS: Record<string, ScoringConfig> = {
  'badminton_standard': {
    gamesPerMatch: 3,
    pointsToWin: 21,
    mustWinBy: 2,
    maxPoints: 30,
  },
  'badminton_short': {
    gamesPerMatch: 3,
    pointsToWin: 15,
    mustWinBy: 2,
    maxPoints: 21,
  },
  'badminton_single_game': {
    gamesPerMatch: 1,
    pointsToWin: 21,
    mustWinBy: 2,
    maxPoints: 30,
  },
  'pickleball': {
    gamesPerMatch: 3,
    pointsToWin: 11,
    mustWinBy: 2,
    maxPoints: 15,
  },
  'table_tennis': {
    gamesPerMatch: 5,
    pointsToWin: 11,
    mustWinBy: 2,
    maxPoints: 15,
  },
};
