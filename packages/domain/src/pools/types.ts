// Pool / level / elimination-cut vocabulary. Moved from src/types/index.ts (ADR-001 E4).
export type LevelingMode = 'pool_position' | 'global_bands';
export type LevelEliminationFormat = 'single_elimination' | 'double_elimination' | 'playoff_8';
export type QualifierCutMode =
  | 'global_top_n'       // Best N across all pools by global rank
  | 'pool_first_global'  // Pool rank breaks ties, then global rank
  | 'top_n_per_pool';    // Top N from each pool (legacy default)
