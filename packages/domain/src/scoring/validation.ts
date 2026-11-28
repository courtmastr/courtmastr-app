import { BADMINTON_CONFIG } from './types';
import type { ScoringConfig } from './types';

export interface GameValidationResult {
  isValid: boolean;
  /** Set when the score is not final. */
  reason?: GameScoreProblem;
  message?: string;
}

export interface ScoringSource {
  gamesPerMatch?: number;
  pointsToWin?: number;
  mustWinBy?: number;
  maxPoints?: number | null;
}

export interface CategoryScoringSource extends ScoringSource {
  scoringOverrideEnabled?: boolean;
  scoringConfig?: Partial<ScoringConfig> | null;
  eliminationScoringEnabled?: boolean;
  eliminationScoringConfig?: Partial<ScoringConfig> | null;
  /** Stored stage id: a number for API-generated brackets, a string for migrated ones. */
  eliminationStageId?: number | string | null;
}

export interface TournamentScoringSource {
  settings?: Partial<ScoringConfig> | null;
}

const isPositiveInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0;

const normalizeGamesPerMatch = (value: unknown, fallback: number): number => {
  if (!isPositiveInteger(value)) return fallback;
  return value % 2 === 1 ? value : fallback;
};

const normalizeMaxPoints = (value: unknown, pointsToWin: number, fallback: number | null): number | null => {
  if (value == null || value === '') return null;
  if (!isPositiveInteger(value)) return fallback;
  return Math.max(value, pointsToWin);
};

export const sanitizeScoringConfig = (
  config?: Partial<ScoringConfig> | null,
  fallback: ScoringConfig = BADMINTON_CONFIG
): ScoringConfig => {
  const gamesPerMatch = normalizeGamesPerMatch(config?.gamesPerMatch, fallback.gamesPerMatch);
  const pointsToWin = isPositiveInteger(config?.pointsToWin) ? config.pointsToWin : fallback.pointsToWin;
  const mustWinBy = isPositiveInteger(config?.mustWinBy) ? config.mustWinBy : fallback.mustWinBy;
  const maxPoints = normalizeMaxPoints(config?.maxPoints, pointsToWin, fallback.maxPoints);

  return {
    gamesPerMatch,
    pointsToWin,
    mustWinBy,
    maxPoints,
  };
};

const extractCategoryScoringSource = (category?: CategoryScoringSource | null): ScoringSource | null => {
  if (!category) return null;

  if (category.scoringConfig) {
    return category.scoringConfig;
  }

  if (
    category.gamesPerMatch != null ||
    category.pointsToWin != null ||
    category.mustWinBy != null ||
    category.maxPoints != null
  ) {
    return {
      gamesPerMatch: category.gamesPerMatch,
      pointsToWin: category.pointsToWin,
      mustWinBy: category.mustWinBy,
      maxPoints: category.maxPoints ?? null,
    };
  }

  return null;
};

export const resolveScoringConfig = (
  tournament?: TournamentScoringSource | null,
  category?: CategoryScoringSource | null
): ScoringConfig => {
  return resolveMatchScoringConfig(tournament?.settings, category);
};

export const resolveMatchScoringConfig = (
  tournamentSettings?: Partial<ScoringConfig> | null,
  category?: CategoryScoringSource | null,
  stageId?: string | number | null
): ScoringConfig => {
  const tournamentConfig = sanitizeScoringConfig(tournamentSettings ?? BADMINTON_CONFIG);

  if (
    stageId != null &&
    category?.eliminationScoringEnabled &&
    category?.eliminationStageId != null &&
    String(stageId) === String(category.eliminationStageId) &&
    category.eliminationScoringConfig
  ) {
    return sanitizeScoringConfig(category.eliminationScoringConfig, tournamentConfig);
  }

  const categoryConfigSource = extractCategoryScoringSource(category);

  if (category?.scoringOverrideEnabled && categoryConfigSource) {
    return sanitizeScoringConfig(categoryConfigSource, tournamentConfig);
  }

  return tournamentConfig;
};

export const getGamesNeeded = (config: ScoringConfig): number => Math.ceil(config.gamesPerMatch / 2);

/**
 * Why a game score is not a final score: `not_finished` when more rallies could still make it one (20-15, 21-20,
 * 25-24), `not_possible` when no game can end there (25-10, 31-29, 30-27, a negative score).
 */
export type GameScoreProblem = 'not_finished' | 'not_possible';

/**
 * Rule R2 (badminton rally scoring, generalised to the config): a game is final when the winner has exactly
 * `pointsToWin` with a lead of at least `mustWinBy`; or the winner is past `pointsToWin` (below the cap) and leads by
 * exactly `mustWinBy`; or the winner has the cap and leads by 1 (30-29) or by exactly `mustWinBy` (30-28, reached
 * from 28-all). The one shared rule for the score pads, manual entry, corrections and the API.
 */
export const validateCompletedGameScore = (
  score1: number,
  score2: number,
  config: ScoringConfig
): GameValidationResult => {
  if (!Number.isInteger(score1) || !Number.isInteger(score2)) {
    return { isValid: false, reason: 'not_possible', message: 'Scores must be whole numbers.' };
  }
  if (score1 < 0 || score2 < 0) {
    return { isValid: false, reason: 'not_possible', message: 'Scores cannot be negative.' };
  }

  const maxPoints = config.maxPoints;
  const maxScore = Math.max(score1, score2);
  const minScore = Math.min(score1, score2);
  const scoreDiff = maxScore - minScore;

  if (maxPoints != null && maxScore > maxPoints) {
    return { isValid: false, reason: 'not_possible', message: `Score cannot exceed ${maxPoints}.` };
  }

  if (score1 === score2) {
    return { isValid: false, reason: 'not_finished', message: 'Game cannot end in a tie.' };
  }

  if (maxScore < config.pointsToWin) {
    return { isValid: false, reason: 'not_finished', message: `Winner must reach ${config.pointsToWin} points.` };
  }

  const atCap = maxPoints != null && maxScore === maxPoints;

  if (maxScore === config.pointsToWin) {
    if (scoreDiff >= config.mustWinBy || atCap) return { isValid: true };
    return { isValid: false, reason: 'not_finished', message: `Winner must lead by ${config.mustWinBy} points.` };
  }

  // Past pointsToWin the game went to deuce: it ends the moment one side leads by mustWinBy, or at the cap.
  if (scoreDiff === config.mustWinBy || (atCap && scoreDiff === 1)) return { isValid: true };
  if (scoreDiff < config.mustWinBy) {
    return { isValid: false, reason: 'not_finished', message: `Winner must lead by ${config.mustWinBy} points.` };
  }
  return {
    isValid: false,
    reason: 'not_possible',
    message: `Past ${config.pointsToWin - 1}-${config.pointsToWin - 1} the winner leads by exactly ${config.mustWinBy}.`,
  };
};

/** "a game ends at 21 with a 2-point lead, or at 30-29" for the config. */
const gameEndRule = (config: ScoringConfig): string =>
  `A game ends at ${config.pointsToWin} with a ${config.mustWinBy}-point lead${config.maxPoints != null && config.maxPoints > config.pointsToWin ? `, or at ${config.maxPoints}-${config.maxPoints - 1}` : ''}.`;

/**
 * The scorer-facing message for a game score that is not final (design review Item 3, spec 6). The same text is
 * shown under the manual entry row and returned by the API.
 */
export const describeGameScoreProblem = (
  gameNumber: number,
  score1: number,
  score2: number,
  config: ScoringConfig
): string | null => {
  const validation = validateCompletedGameScore(score1, score2, config);
  if (validation.isValid) return null;
  if (validation.reason === 'not_finished') return `Game ${gameNumber} is not finished. ${gameEndRule(config)}`;
  const deuce = config.pointsToWin - 1;
  const upTo = config.maxPoints != null && config.maxPoints > config.pointsToWin ? `, up to ${config.maxPoints}-${config.maxPoints - 1}` : '';
  return `Game ${gameNumber}: ${score1}-${score2} is not a possible score. Past ${deuce}-${deuce} the winner leads by exactly ${config.mustWinBy}${upTo}.`;
};

export interface MatchEntryRow {
  /** Empty (null) when the game was not played. */
  score1: number | null;
  score2: number | null;
}

export interface MatchEntryValidation {
  /** One message per row (index = game number - 1); null when the row is fine. */
  rowErrors: (string | null)[];
  /** A problem with the match as a whole (no winner yet), shown once under the rows. */
  matchError: string | null;
  /** The finished games, in order, when every row is valid. */
  games: { gameNumber: number; score1: number; score2: number; winner: 1 | 2 }[];
  /** The side that won the match, when the games decide it. */
  winner: 1 | 2 | null;
  isValid: boolean;
}

const isBlankRow = (row: MatchEntryRow): boolean =>
  (row.score1 == null || Number.isNaN(row.score1)) && (row.score2 == null || Number.isNaN(row.score2));

/**
 * Validates a whole manual score sheet (manual entry and corrections): every filled row must be a final score, games
 * are played in order, no game follows the deciding one, and one side must win the match. A 0-0 row counts as empty.
 */
export const validateMatchEntry = (rows: readonly MatchEntryRow[], config: ScoringConfig): MatchEntryValidation => {
  const gamesNeeded = getGamesNeeded(config);
  const rowErrors: (string | null)[] = rows.map(() => null);
  const games: MatchEntryValidation['games'] = [];
  let wins1 = 0;
  let wins2 = 0;
  let decidedAt: number | null = null;
  let gap = false;

  rows.forEach((row, index) => {
    const gameNumber = index + 1;
    const blank = isBlankRow(row) || (row.score1 === 0 && row.score2 === 0);
    if (blank) {
      if (decidedAt == null) gap = true;
      return;
    }
    if (decidedAt != null) {
      const before = Array.from({ length: decidedAt }, (_, i) => i + 1);
      const list = before.length > 1 ? `${before.slice(0, -1).join(', ')} and ${before[before.length - 1]}` : `${before[0]}`;
      rowErrors[index] = `Game ${gameNumber} was not needed. Clear it or correct game${before.length > 1 ? 's' : ''} ${list}.`;
      return;
    }
    if (gap) {
      rowErrors[index] = `Game ${gameNumber} follows an empty game. Enter the games in the order they were played.`;
      return;
    }
    const score1 = row.score1 ?? 0;
    const score2 = row.score2 ?? 0;
    const problem = describeGameScoreProblem(gameNumber, score1, score2, config);
    if (problem) {
      rowErrors[index] = problem;
      return;
    }
    const winner: 1 | 2 = score1 > score2 ? 1 : 2;
    if (winner === 1) wins1++;
    else wins2++;
    games.push({ gameNumber, score1, score2, winner });
    if (wins1 >= gamesNeeded || wins2 >= gamesNeeded) decidedAt = gameNumber;
  });

  const winner: 1 | 2 | null = wins1 >= gamesNeeded ? 1 : wins2 >= gamesNeeded ? 2 : null;
  const rowsValid = rowErrors.every((error) => error == null);
  const matchError = rowsValid && winner == null ? `Enter enough games for one side to win ${gamesNeeded}.` : null;
  return { rowErrors, matchError, games, winner, isValid: rowsValid && winner != null };
};

export const getScoreInputMax = (config: ScoringConfig): number =>
  config.maxPoints ?? Math.max(config.pointsToWin + config.mustWinBy + 10, config.pointsToWin + 1);
