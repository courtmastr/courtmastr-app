/**
 * Feeder matches of a knockout bracket (pure): which earlier matches decide the players of a match, so the scheduler
 * never plans a later round before the rounds that feed it (design review item 11, T-09).
 *
 * The rule is structural, from the brackets-manager layout (stage type, group side, round number, match number):
 * - round robin: none (the rest rule between a team's matches already orders them);
 * - inside one elimination group, round r is fed by round r-1: match n by matches 2n-1 and 2n when the previous
 *   round has twice the matches, by match n when it has as many (losers-bracket major rounds), otherwise by the whole
 *   previous round;
 * - losers bracket round 1 is fed by winners round 1 (2n-1, 2n), and losers round 2k by winners round k+1 (all of it:
 *   the order losers drop in depends on the seeding method);
 * - a single-elimination consolation match (third place) is fed by the winners round before the final;
 * - the grand final is fed by the last winners and the last losers round, and the reset by the grand final.
 * When in doubt the rule names more feeders, never fewer: a later start is safe, an earlier one is not.
 */

export type FeederStageType = 'round_robin' | 'single_elimination' | 'double_elimination';
export type FeederBracketSide = 'winners' | 'losers' | 'finals';

export interface FeederMatchInput {
  id: string;
  /** Bracket scope (category or level); feeders never cross scopes. */
  scope: string;
  stageId: string;
  stageType: FeederStageType;
  bracket: FeederBracketSide;
  /** Round number inside the group (1-based). */
  round: number;
  /** Match number inside the round (1-based). */
  matchNumber: number;
}

const roundKey = (m: Pick<FeederMatchInput, 'scope' | 'stageId' | 'bracket'>, round: number): string =>
  `${m.scope}\u0000${m.stageId}\u0000${m.bracket}\u0000${round}`;

/** Feeder ids per match id; matches without feeders are left out. */
export const computeFeeders = (matches: readonly FeederMatchInput[]): Map<string, string[]> => {
  const rounds = new Map<string, FeederMatchInput[]>();
  const lastRound = new Map<string, number>();
  for (const match of matches) {
    if (match.stageType === 'round_robin') continue;
    const key = roundKey(match, match.round);
    (rounds.get(key) ?? rounds.set(key, []).get(key)!).push(match);
    const sideKey = roundKey(match, 0);
    lastRound.set(sideKey, Math.max(lastRound.get(sideKey) ?? 0, match.round));
  }
  for (const list of rounds.values()) list.sort((a, b) => a.matchNumber - b.matchNumber);

  const roundOf = (m: FeederMatchInput, bracket: FeederBracketSide, round: number): FeederMatchInput[] =>
    round >= 1 ? (rounds.get(roundKey({ ...m, bracket }, round)) ?? []) : [];
  const ids = (list: readonly FeederMatchInput[]): string[] => list.map((m) => m.id);

  /** Feeders of match n from a previous round, by the size of that round relative to the current one. */
  const fromPrevious = (match: FeederMatchInput, current: readonly FeederMatchInput[], previous: readonly FeederMatchInput[]): string[] => {
    if (previous.length === 0) return [];
    const byNumber = (n: number): FeederMatchInput | undefined => previous.find((p) => p.matchNumber === n);
    if (previous.length === current.length * 2) {
      const pair = [byNumber(2 * match.matchNumber - 1), byNumber(2 * match.matchNumber)];
      if (pair.every(Boolean)) return ids(pair as FeederMatchInput[]);
    }
    if (previous.length === current.length) {
      const same = byNumber(match.matchNumber);
      if (same) return [same.id];
    }
    return ids(previous);
  };

  const out = new Map<string, string[]>();
  for (const match of matches) {
    if (match.stageType === 'round_robin') continue;
    const current = roundOf(match, match.bracket, match.round);
    let feeders: string[] = [];
    if (match.bracket === 'winners') {
      feeders = fromPrevious(match, current, roundOf(match, 'winners', match.round - 1));
    } else if (match.bracket === 'losers') {
      if (match.round === 1) {
        feeders = fromPrevious(match, current, roundOf(match, 'winners', 1));
      } else {
        feeders = fromPrevious(match, current, roundOf(match, 'losers', match.round - 1));
        if (match.round % 2 === 0) feeders = [...feeders, ...ids(roundOf(match, 'winners', match.round / 2 + 1))];
      }
    } else if (match.stageType === 'single_elimination') {
      // Consolation (third place) match: the losers of the semi-finals.
      const winnersLast = lastRound.get(roundKey({ ...match, bracket: 'winners' }, 0)) ?? 0;
      feeders = ids(roundOf(match, 'winners', winnersLast - 1));
    } else if (match.round === 1) {
      const winnersLast = lastRound.get(roundKey({ ...match, bracket: 'winners' }, 0)) ?? 0;
      const losersLast = lastRound.get(roundKey({ ...match, bracket: 'losers' }, 0)) ?? 0;
      feeders = [...ids(roundOf(match, 'winners', winnersLast)), ...ids(roundOf(match, 'losers', losersLast))];
    } else {
      feeders = ids(roundOf(match, 'finals', match.round - 1));
    }
    const unique = [...new Set(feeders)].filter((f) => f !== match.id);
    if (unique.length > 0) out.set(match.id, unique);
  }
  return out;
};
