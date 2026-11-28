// Round titles of the public bracket tree (design review item 8). Main-draw rounds are named by how many matches
// they hold; losers rounds and the grand final keep the projector's label.
import type { BracketRound } from '@/types';

const BY_SIZE: Record<number, { title: string; short: string }> = {
  1: { title: 'Final', short: 'Final' },
  2: { title: 'Semi-finals', short: 'SF' },
  4: { title: 'Quarter-finals', short: 'QF' },
  8: { title: 'Round of 16', short: 'R16' },
  16: { title: 'Round of 32', short: 'R32' },
};

export interface TreeRound {
  readonly key: string;
  readonly title: string;
  /** Label of the round picker chip on a phone. */
  readonly short: string;
  readonly round: BracketRound;
  /** The next round holds half as many matches, so this round's boxes join in pairs. */
  readonly feedsNext: boolean;
}

const isMainDrawRound = (label: string): boolean => /^round\s+\d+$/i.test(label.trim());

/** The rounds in order with their titles; only main-draw rounds are renamed by size. */
export const treeRounds = (rounds: readonly BracketRound[]): TreeRound[] =>
  rounds.map((round, i) => {
    const size = round.matches.length;
    const named = isMainDrawRound(round.label) ? BY_SIZE[size] : undefined;
    const roundNumber = /(\d+)/.exec(round.label)?.[1];
    const next = rounds[i + 1];
    return {
      key: `${i}-${round.label}`,
      title: named?.title ?? (isMainDrawRound(round.label) ? `Round ${roundNumber}` : round.label),
      short: named?.short ?? (isMainDrawRound(round.label) && roundNumber ? `R${roundNumber}` : round.label),
      round,
      feedsNext: Boolean(next) && size > 1 && next.matches.length * 2 === size,
    };
  });

/** Matches of a round in pairs (the two boxes that feed one box of the next round). */
export const inPairs = <T>(items: readonly T[]): T[][] => {
  const pairs: T[][] = [];
  for (let i = 0; i < items.length; i += 2) pairs.push(items.slice(i, i + 2));
  return pairs;
};
