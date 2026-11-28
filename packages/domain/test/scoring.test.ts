import { describe, expect, it } from 'vitest';
import {
  BADMINTON_CONFIG,
  SCORING_PRESETS,
  countWins,
  determineWinner,
  getGamesNeeded,
  getPendingGameCompletion,
  getScoreInputMax,
  resolveMatchScoringConfig,
  resolveScoringConfig,
  sanitizeScoringConfig,
  validateCompletedGameScore,
  describeGameScoreProblem,
  validateMatchEntry,
  type GameScore,
  type ScoringConfig,
} from '../src';

const game = (gameNumber: number, score1: number, score2: number, winnerId?: string, isComplete = true): GameScore => ({
  gameNumber,
  score1,
  score2,
  winnerId,
  isComplete,
});

describe('validateCompletedGameScore (rally scoring, BWF defaults)', () => {
  const config: ScoringConfig = BADMINTON_CONFIG;

  it('accepts 21-19 and a win-by-2 deuce like 24-22', () => {
    expect(validateCompletedGameScore(21, 19, config).isValid).toBe(true);
    expect(validateCompletedGameScore(22, 24, config).isValid).toBe(true);
  });

  it('accepts the 30-29 cap without a 2-point margin', () => {
    expect(validateCompletedGameScore(30, 29, config).isValid).toBe(true);
  });

  it('rejects scores above the cap, ties, negatives, short games and 1-point leads', () => {
    expect(validateCompletedGameScore(31, 29, config)).toEqual({ isValid: false, reason: 'not_possible', message: 'Score cannot exceed 30.' });
    expect(validateCompletedGameScore(21, 21, config)).toEqual({ isValid: false, reason: 'not_finished', message: 'Game cannot end in a tie.' });
    expect(validateCompletedGameScore(-1, 21, config)).toEqual({ isValid: false, reason: 'not_possible', message: 'Scores cannot be negative.' });
    expect(validateCompletedGameScore(20, 15, config)).toEqual({ isValid: false, reason: 'not_finished', message: 'Winner must reach 21 points.' });
    expect(validateCompletedGameScore(22, 21, config)).toEqual({ isValid: false, reason: 'not_finished', message: 'Winner must lead by 2 points.' });
  });

  it('rule R2: past 21 the winner leads by exactly 2, up to the cap', () => {
    for (const [a, b] of [[21, 19], [22, 20], [29, 27], [30, 29], [21, 0], [30, 28]]) {
      expect(validateCompletedGameScore(a, b, config).isValid).toBe(true);
      expect(validateCompletedGameScore(b, a, config).isValid).toBe(true);
    }
    expect(validateCompletedGameScore(25, 10, config).reason).toBe('not_possible');
    expect(validateCompletedGameScore(30, 27, config).reason).toBe('not_possible');
    expect(validateCompletedGameScore(31, 29, config).reason).toBe('not_possible');
    expect(validateCompletedGameScore(21, 20, config).reason).toBe('not_finished');
    expect(validateCompletedGameScore(29, 28, config).reason).toBe('not_finished');
  });

  it('describes a bad game score with the scorer-facing copy', () => {
    expect(describeGameScoreProblem(1, 21, 20, config)).toBe('Game 1 is not finished. A game ends at 21 with a 2-point lead, or at 30-29.');
    expect(describeGameScoreProblem(2, 25, 10, config)).toBe('Game 2: 25-10 is not a possible score. Past 20-20 the winner leads by exactly 2, up to 30-29.');
    expect(describeGameScoreProblem(1, 21, 19, config)).toBeNull();
  });
});

describe('validateMatchEntry (manual entry and corrections)', () => {
  const config: ScoringConfig = BADMINTON_CONFIG;
  const row = (score1: number | null, score2: number | null) => ({ score1, score2 });

  it('accepts a two-game and a three-game match, treating 0-0 and blank rows as not played', () => {
    expect(validateMatchEntry([row(21, 19), row(22, 20), row(0, 0)], config)).toMatchObject({ isValid: true, winner: 1, matchError: null });
    expect(validateMatchEntry([row(21, 19), row(19, 21), row(29, 27)], config)).toMatchObject({ isValid: true, winner: 1 });
    expect(validateMatchEntry([row(18, 21), row(30, 29), row(null, null)], config)).toMatchObject({ isValid: false, matchError: 'Enter enough games for one side to win 2.' });
  });

  it('flags each bad row, games after the decider and a missing winner', () => {
    const bad = validateMatchEntry([row(25, 10), row(21, 20), row(null, null)], config);
    expect(bad.rowErrors[0]).toContain('25-10 is not a possible score');
    expect(bad.rowErrors[1]).toContain('Game 2 is not finished');
    expect(bad.isValid).toBe(false);
    expect(validateMatchEntry([row(21, 10), row(21, 10), row(21, 10)], config).rowErrors[2]).toBe('Game 3 was not needed. Clear it or correct games 1 and 2.');
  });
});

describe('validateCompletedGameScore without a cap', () => {
  it('applies no cap when maxPoints is null', () => {
    const uncapped: ScoringConfig = { ...SCORING_PRESETS.badminton_standard, maxPoints: null };
    expect(validateCompletedGameScore(35, 33, uncapped).isValid).toBe(true);
    expect(validateCompletedGameScore(35, 34, uncapped).isValid).toBe(false);
  });
});

describe('sanitizeScoringConfig / resolveScoringConfig', () => {
  it('falls back for invalid values and forces an odd games-per-match', () => {
    expect(sanitizeScoringConfig({ gamesPerMatch: 2, pointsToWin: 0, mustWinBy: -1, maxPoints: 5 })).toEqual({
      gamesPerMatch: 3,
      pointsToWin: 21,
      mustWinBy: 2,
      maxPoints: 21,
    });
  });

  it('treats null or empty maxPoints as no cap', () => {
    expect(sanitizeScoringConfig({ maxPoints: null }).maxPoints).toBeNull();
  });

  it('applies the elimination override for a migrated (string) stage id as well as a numeric one', () => {
    const settings = { gamesPerMatch: 3, pointsToWin: 21, mustWinBy: 2, maxPoints: 30 };
    const override = { eliminationScoringEnabled: true, eliminationScoringConfig: { pointsToWin: 15 } };
    expect(resolveMatchScoringConfig(settings, { ...override, eliminationStageId: 'aB3dE5fG7hJ9kL1mN2pQ' }, 'aB3dE5fG7hJ9kL1mN2pQ').pointsToWin).toBe(15);
    expect(resolveMatchScoringConfig(settings, { ...override, eliminationStageId: 4 }, '4').pointsToWin).toBe(15);
    expect(resolveMatchScoringConfig(settings, { ...override, eliminationStageId: 'aB3dE5fG7hJ9kL1mN2pQ' }, 'other').pointsToWin).toBe(21);
  });

  it('uses the category override only when the override flag is on', () => {
    const tournament = { settings: { gamesPerMatch: 3, pointsToWin: 21, mustWinBy: 2, maxPoints: 30 } };
    const category = { pointsToWin: 15, gamesPerMatch: 1, maxPoints: null };
    expect(resolveScoringConfig(tournament, category).pointsToWin).toBe(21);
    expect(resolveScoringConfig(tournament, { ...category, scoringOverrideEnabled: true })).toEqual({
      gamesPerMatch: 1,
      pointsToWin: 15,
      mustWinBy: 2,
      maxPoints: null,
    });
  });

  it('derives games needed and the score input max', () => {
    expect(getGamesNeeded(BADMINTON_CONFIG)).toBe(2);
    expect(getGamesNeeded(SCORING_PRESETS.table_tennis)).toBe(3);
    expect(getScoreInputMax(BADMINTON_CONFIG)).toBe(30);
    expect(getScoreInputMax({ gamesPerMatch: 1, pointsToWin: 21, mustWinBy: 2, maxPoints: null })).toBe(33);
  });
});

describe('match winner determination', () => {
  it('counts only completed games', () => {
    expect(countWins([game(1, 21, 10, 'a'), game(2, 5, 3, 'b', false)], 'a', 'b')).toEqual({ p1Wins: 1, p2Wins: 0 });
  });

  it('completes a best-of-3 after two game wins', () => {
    const games = [game(1, 21, 10, 'a'), game(2, 18, 21, 'b'), game(3, 21, 19, 'a')];
    expect(determineWinner(games, 'a', 'b', BADMINTON_CONFIG)).toEqual({ isComplete: true, winnerId: 'a' });
    expect(determineWinner(games.slice(0, 2), 'a', 'b', BADMINTON_CONFIG)).toEqual({ isComplete: false });
  });

  it('completes a single-game match after one win', () => {
    const config = SCORING_PRESETS.badminton_single_game;
    expect(determineWinner([game(1, 15, 21, 'b')], 'a', 'b', config)).toEqual({ isComplete: true, winnerId: 'b' });
  });

  it('reports whether an in-progress game can be completed and by whom', () => {
    expect(getPendingGameCompletion(game(1, 21, 19, undefined, false), 'a', 'b', BADMINTON_CONFIG)).toEqual({
      canComplete: true,
      winnerId: 'a',
    });
    expect(getPendingGameCompletion(game(1, 21, 20, undefined, false), 'a', 'b', BADMINTON_CONFIG)).toEqual({ canComplete: false });
    expect(getPendingGameCompletion(game(1, 21, 10, 'a', true), 'a', 'b', BADMINTON_CONFIG)).toEqual({ canComplete: false });
  });
});
