// Effective ranking preset / progression resolution (tournament default + category override).
// Moved from src/features/leaderboard/effectiveRankingConfig.ts (ADR-001 E4).
import type {
  RankingPresetId,
  RankingProgressionMode,
} from './types';
import {
  DEFAULT_RANKING_PRESET,
  DEFAULT_RANKING_PROGRESSION,
  RANKING_PRESETS,
} from './rankingPresets';

export interface EffectiveRankingConfig {
  preset: RankingPresetId;
  progressionMode: RankingProgressionMode;
}

/** Tournament-level ranking defaults (subset of TournamentSettings). */
export interface RankingTournamentSettings {
  rankingPresetDefault?: RankingPresetId;
  progressionModeDefault?: RankingProgressionMode;
}

/** Category-level ranking overrides (subset of Category). */
export interface RankingCategorySettings {
  rankingPresetOverride?: RankingPresetId | null;
  progressionModeOverride?: RankingProgressionMode | null;
}

const isValidPresetId = (preset: unknown): preset is RankingPresetId => {
  return typeof preset === 'string' && preset in RANKING_PRESETS;
};

export const resolveEffectiveRankingConfig = (
  tournamentSettings: Partial<RankingTournamentSettings>,
  categorySettings: Partial<RankingCategorySettings>
): EffectiveRankingConfig => {
  const tournamentPreset = isValidPresetId(tournamentSettings.rankingPresetDefault)
    ? tournamentSettings.rankingPresetDefault
    : DEFAULT_RANKING_PRESET;

  const preset = isValidPresetId(categorySettings.rankingPresetOverride)
    ? categorySettings.rankingPresetOverride
    : tournamentPreset;

  const progressionMode = categorySettings.progressionModeOverride
    ?? tournamentSettings.progressionModeDefault
    ?? DEFAULT_RANKING_PROGRESSION;

  return {
    preset,
    progressionMode,
  };
};
