/**
 * Pool -> knockout draw (pure, design review item 10, T-08).
 *
 * crossPoolDraw places the qualifiers into bracket slots so teams from the same pool meet as late as possible:
 * pool winners are seeded first (by their global rank), then the runners-up, and so on; inside each finishing tier a
 * team takes the free seed that keeps it furthest from the teams of its own pool already placed. With two pools the
 * semi-finals are A1 v B2 and B1 v A2. The returned slot order is played as-is (brackets-manager seedOrdering
 * `natural`): slots 0 and 1 meet in round 1, then 2 and 3, and so on.
 *
 * findUnbreakableQualifierTies finds pools where teams are level on every tie-break (wins, games, points and their
 * head-to-head results) across the qualifying cut, so the organizer has to choose or draw lots (PD-3).
 */
import { comparePoolStandingsEntries, type PoolStandingsMatch } from '../standings/poolStandings';
import { computeEliminationPreview } from './elimination';
import type { PoolLevelParticipant } from './leveling';
import type { QualifierCutMode } from './types';

export interface DrawEntry {
  registrationId: string;
  poolId: string;
  poolRank: number;
  globalRank: number;
}

const nextPowerOfTwo = (n: number): number => Math.pow(2, Math.ceil(Math.log2(Math.max(n, 2))));

/** Seed number in each slot of a standard bracket: 1 v N, and seeds 1 and 2 can only meet in the final. */
export const standardSlotSeeds = (bracketSize: number): number[] => {
  let slots = [1, 2];
  while (slots.length < bracketSize) {
    const size = slots.length * 2;
    slots = slots.flatMap((seed) => [seed, size + 1 - seed]);
  }
  return slots;
};

/** Round (1-based) in which the teams in two slots of the bracket can first meet. */
const meetingRound = (slotA: number, slotB: number): number => Math.floor(Math.log2(slotA ^ slotB)) + 1;

/**
 * Bracket slots (registration ids, null for a BYE) for the qualifiers. `bracketSize` caps the draw (e.g. 8 for a
 * playoff of eight); qualifiers beyond it are left out, as the bracket has no room for them.
 */
export const crossPoolDraw = (entries: readonly DrawEntry[], options: { bracketSize?: number } = {}): (string | null)[] => {
  const ordered = [...entries].sort((a, b) => a.poolRank - b.poolRank || a.globalRank - b.globalRank);
  const size = options.bracketSize ?? nextPowerOfTwo(ordered.length);
  const seeded = ordered.slice(0, size);
  const slotSeeds = standardSlotSeeds(size);
  const slotOfSeed = new Map(slotSeeds.map((seed, slot) => [seed, slot]));
  const slotsByPool = new Map<string, number[]>();
  const seedOf = new Map<string, number>();

  let next = 1;
  const tiers = new Map<number, DrawEntry[]>();
  for (const entry of seeded) (tiers.get(entry.poolRank) ?? tiers.set(entry.poolRank, []).get(entry.poolRank)!).push(entry);
  for (const rank of [...tiers.keys()].sort((a, b) => a - b)) {
    const tier = tiers.get(rank) as DrawEntry[];
    const free = tier.map((_, index) => next + index);
    next += tier.length;
    for (const entry of tier) {
      const own = slotsByPool.get(entry.poolId) ?? [];
      let best = free[0];
      let bestScore = -1;
      for (const seed of free) {
        const slot = slotOfSeed.get(seed) as number;
        const score = own.length === 0 ? Number.POSITIVE_INFINITY : Math.min(...own.map((s) => meetingRound(s, slot)));
        if (score > bestScore) {
          best = seed;
          bestScore = score;
        }
      }
      free.splice(free.indexOf(best), 1);
      seedOf.set(entry.registrationId, best);
      slotsByPool.set(entry.poolId, [...own, slotOfSeed.get(best) as number]);
    }
  }

  const bySeed = new Map([...seedOf].map(([registrationId, seed]) => [seed, registrationId]));
  return slotSeeds.map((seed) => bySeed.get(seed) ?? null);
};

/** "Final", "Semi-final 2", "Quarter-final 3" or "Match 5" for match `index` (0-based) of a first round. */
export const firstRoundMatchLabel = (matchCount: number, index: number): string => {
  if (matchCount === 1) return 'Final';
  if (matchCount === 2) return `Semi-final ${index + 1}`;
  if (matchCount === 4) return `Quarter-final ${index + 1}`;
  return `Match ${index + 1}`;
};

export interface QualifierTie {
  poolId: string;
  poolLabel: string;
  /** How many of the tied teams advance. */
  places: number;
  /** The tied teams, in their current (arbitrary) order. */
  registrationIds: string[];
}

export type TieResolutionMethod = 'organizer' | 'lots';

export interface TieResolution {
  poolId: string;
  advancingRegistrationIds: string[];
  method: TieResolutionMethod;
}

const levelOnStats = (a: PoolLevelParticipant, b: PoolLevelParticipant): boolean =>
  a.matchPoints === b.matchPoints &&
  a.matchesWon === b.matchesWon &&
  a.gameDifference === b.gameDifference &&
  a.pointDifference === b.pointDifference &&
  a.gamesWon === b.gamesWon;

/** True when the head-to-head matches among `ids` leave every team with the same number of wins. */
const levelHeadToHead = (ids: readonly string[], matches: readonly PoolStandingsMatch[]): boolean => {
  const group = new Set(ids);
  const wins = new Map(ids.map((id) => [id, 0]));
  for (const match of matches) {
    if (!match.participant1Id || !match.participant2Id) continue;
    if (!group.has(match.participant1Id) || !group.has(match.participant2Id)) continue;
    if ((match.status !== 'completed' && match.status !== 'walkover') || !match.winnerId) continue;
    if (wins.has(match.winnerId)) wins.set(match.winnerId, (wins.get(match.winnerId) as number) + 1);
  }
  return new Set(wins.values()).size <= 1;
};

/**
 * Pools where teams level on every tie-break straddle the qualifying cut. `perPool` is how many teams advance from
 * each pool: a number for the per-pool cut, or a function of the pool for the global cuts (how many of that pool's
 * teams the cut took, see `advancingPerPool`). Only meaningful once pool play is complete.
 */
export const findUnbreakableQualifierTies = (
  participants: readonly PoolLevelParticipant[],
  matches: readonly PoolStandingsMatch[],
  perPool: number | ((poolId: string) => number),
): QualifierTie[] => {
  const byPool = new Map<string, PoolLevelParticipant[]>();
  for (const p of participants) (byPool.get(p.poolId) ?? byPool.set(p.poolId, []).get(p.poolId)!).push(p);
  const ties: QualifierTie[] = [];
  for (const [poolId, pool] of byPool) {
    const sorted = [...pool].sort((a, b) => a.poolRank - b.poolRank || comparePoolStandingsEntries(a, b));
    const places = typeof perPool === 'number' ? perPool : perPool(poolId);
    if (sorted.length <= places || places < 1) continue;
    const lastIn = sorted[places - 1];
    const firstOut = sorted[places];
    if (!levelOnStats(lastIn, firstOut)) continue;
    const group = sorted.filter((p) => levelOnStats(p, lastIn));
    const ids = group.map((p) => p.registrationId);
    if (!levelHeadToHead(ids, matches)) continue;
    const above = sorted.indexOf(group[0]);
    ties.push({ poolId, poolLabel: lastIn.poolLabel, places: places - above, registrationIds: ids });
  }
  return ties.sort((a, b) => a.poolLabel.localeCompare(b.poolLabel));
};

/** poolId of a tie across pools at a global cut (R-03): no pool order decides it, so it is settled as one group. */
export const CUT_TIE_ID = 'cut';

/**
 * Every unbreakable tie a cut runs through (R-03), in any cut mode: a tie inside a pool that the cut splits (each pool
 * checked at the number of its teams the cut took), and for the global cuts a tie across pools at the cut line itself
 * (teams from different pools level on every statistic, which no head-to-head can separate). A pool tie wholly inside
 * the cross-pool tie is settled with it and not listed twice. Only meaningful once pool play is complete.
 */
export const findQualifierCutTies = (
  participants: readonly PoolLevelParticipant[],
  matches: readonly PoolStandingsMatch[],
  mode: QualifierCutMode,
  count: number,
): QualifierTie[] => {
  const preview = computeEliminationPreview([...participants], count, mode);
  if (mode === 'top_n_per_pool') return findUnbreakableQualifierTies(participants, matches, count);
  const advancingIds = preview.advancing.map((p) => p.registrationId);
  const poolTies = findUnbreakableQualifierTies(participants, matches, advancingPerPool(participants, advancingIds));
  const lastIn = preview.advancing[preview.advancing.length - 1];
  const firstOut = preview.eliminated[0];
  const sameTier = (p: PoolLevelParticipant): boolean => mode !== 'pool_first_global' || p.poolRank === lastIn.poolRank;
  if (!lastIn || !firstOut || !levelOnStats(lastIn, firstOut) || !sameTier(firstOut)) return poolTies;
  const ordered = [...preview.advancing, ...preview.eliminated];
  const group = ordered.filter((p) => levelOnStats(p, lastIn) && sameTier(p));
  if (new Set(group.map((p) => p.poolId)).size < 2) return poolTies;
  const ids = group.map((p) => p.registrationId);
  const inGroup = new Set(ids);
  const cross: QualifierTie = {
    poolId: CUT_TIE_ID,
    poolLabel: 'Last qualifying places',
    places: preview.advancing.filter((p) => inGroup.has(p.registrationId)).length,
    registrationIds: ids,
  };
  return [...poolTies.filter((t) => !t.registrationIds.every((id) => inGroup.has(id))), cross];
};

/**
 * How many of each pool's teams a cut takes: the per-pool count for the global cuts (R-03), so a tie inside a pool
 * that the global order splits asks the organizer exactly as the per-pool cut does.
 */
export const advancingPerPool = (participants: readonly PoolLevelParticipant[], advancingRegistrationIds: readonly string[]): ((poolId: string) => number) => {
  const advancing = new Set(advancingRegistrationIds);
  const counts = new Map<string, number>();
  for (const p of participants) if (advancing.has(p.registrationId)) counts.set(p.poolId, (counts.get(p.poolId) ?? 0) + 1);
  return (poolId: string): number => counts.get(poolId) ?? 0;
};

/** Why a resolution does not settle its tie, or null when it does. */
export const tieResolutionProblem = (tie: QualifierTie, resolution: TieResolution | undefined): string | null => {
  if (!resolution) return `${tie.poolLabel}: ${tie.registrationIds.length} teams are level on every tie-break. Choose who advances.`;
  const chosen = new Set(resolution.advancingRegistrationIds);
  if (chosen.size !== tie.places) return `${tie.poolLabel}: choose exactly ${tie.places} of the tied teams.`;
  if ([...chosen].some((id) => !tie.registrationIds.includes(id))) return `${tie.poolLabel}: only the tied teams can be chosen.`;
  return null;
};

/** The qualifier list with each tie settled: the chosen teams in, the other tied teams out. */
export const applyTieResolutions = (
  qualifiers: readonly string[],
  ties: readonly QualifierTie[],
  resolutions: readonly TieResolution[],
): string[] => {
  let out = [...qualifiers];
  for (const tie of ties) {
    const resolution = resolutions.find((r) => r.poolId === tie.poolId);
    if (!resolution) continue;
    const tied = new Set(tie.registrationIds);
    out = [...out.filter((id) => !tied.has(id)), ...resolution.advancingRegistrationIds];
  }
  return out.filter((id, index, all) => all.indexOf(id) === index);
};

/**
 * Draw entries for the qualifiers: their pool and finishing place, where a team chosen out of a tie takes the tied
 * places in the order it was chosen. Qualifiers without a pool ranking are left out.
 */
export const drawEntriesFor = (
  qualifiers: readonly string[],
  participants: readonly PoolLevelParticipant[],
  ties: readonly QualifierTie[] = [],
  resolutions: readonly TieResolution[] = [],
): DrawEntry[] => {
  const byId = new Map(participants.map((p) => [p.registrationId, p]));
  const rankOverride = new Map<string, number>();
  for (const tie of ties) {
    const resolution = resolutions.find((r) => r.poolId === tie.poolId);
    // A tie across pools keeps every team's own pool place; only a pool tie reorders its pool.
    if (!resolution || tie.poolId === CUT_TIE_ID) continue;
    const firstRank = Math.min(...tie.registrationIds.map((id) => byId.get(id)?.poolRank ?? Number.POSITIVE_INFINITY));
    resolution.advancingRegistrationIds.forEach((id, index) => rankOverride.set(id, firstRank + index));
  }
  return qualifiers.flatMap((id) => {
    const p = byId.get(id);
    return p ? [{ registrationId: id, poolId: p.poolId, poolRank: rankOverride.get(id) ?? p.poolRank, globalRank: p.globalRank }] : [];
  });
};
