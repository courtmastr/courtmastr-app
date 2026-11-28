// Round titles of the public bracket tree (design review item 8). Main-draw rounds are named by how many matches
// they hold; losers rounds and the grand final keep the projector's label, and a single-elimination finals group is
// the third-place match.
import { computeFeeders, type FeederBracketSide, type FeederMatchInput } from '@courtmastr/domain';
import { isPlaceholderName } from '@/features/public/utils/publicMatch';
import type { BracketRound, MatchSnapshot } from '@/types';

const BY_SIZE: Record<number, { title: string; short: string }> = {
  1: { title: 'Final', short: 'Final' },
  2: { title: 'Semi-finals', short: 'SF' },
  4: { title: 'Quarter-finals', short: 'QF' },
  8: { title: 'Round of 16', short: 'R16' },
  16: { title: 'Round of 32', short: 'R32' },
};
const THIRD_PLACE = { title: 'Third place', short: '3rd' };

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
export const treeRounds = (rounds: readonly BracketRound[]): TreeRound[] => {
  // Without a losers bracket the finals group is the third-place match (the projector labels it "Grand final").
  const thirdPlace = !rounds.some((r) => /^losers/i.test(r.label.trim()));
  return rounds.map((round, i) => {
    const size = round.matches.length;
    const named = isMainDrawRound(round.label) ? BY_SIZE[size] : thirdPlace && /^grand final$/i.test(round.label.trim()) ? THIRD_PLACE : undefined;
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
};

/** Matches of a round in pairs (the two boxes that feed one box of the next round). */
export const inPairs = <T>(items: readonly T[]): T[][] => {
  const pairs: T[][] = [];
  for (let i = 0; i < items.length; i += 2) pairs.push(items.slice(i, i + 2));
  return pairs;
};

/** Text of a bracket box side whose player is not known yet: "Bye", "Winner of QF2", "Loser of SF1". */
export type SlotLabels = Partial<Record<1 | 2, string>>;

const sideOfRound = (label: string): FeederBracketSide => {
  if (isMainDrawRound(label)) return 'winners';
  return /^losers/i.test(label.trim()) ? 'losers' : 'finals';
};

/** "QF2", "SF1"; a short name that ends in a digit gets " M" before the match number ("R16 M3"). */
const matchRef = (short: string, matchNumber: number): string => `${short}${/\d$/.test(short) ? ' M' : ''}${matchNumber}`;

/**
 * Labels for the empty sides of the bracket boxes, by match id (design review item 8, #284). A BYE shows "Bye" on
 * its empty side. Any other empty side names the match that feeds it, by the shared structural feeder rule
 * (computeFeeders): "Winner of QF2" in the main draw, "Loser of SF1" in a single-elimination third-place match. Sides
 * whose feeder the snapshot cannot tell (the losers bracket, the grand final) get no label and read "To be decided".
 */
export const bracketSlotLabels = (rounds: readonly TreeRound[]): Map<string, SlotLabels> => {
  const stageType = rounds.some((r) => sideOfRound(r.round.label) === 'losers') ? 'double_elimination' : 'single_elimination';
  const inputs: FeederMatchInput[] = [];
  const refOf = new Map<string, string>();
  const matchById = new Map<string, MatchSnapshot>();
  for (const r of rounds) {
    const bracket = sideOfRound(r.round.label);
    const round = Number(/(\d+)/.exec(r.round.label)?.[1] ?? 1);
    r.round.matches.forEach((m, i) => {
      const matchNumber = m.matchNumber ?? i + 1;
      inputs.push({ id: m.id, scope: 'bracket', stageId: 'knockout', stageType, bracket, round, matchNumber });
      refOf.set(m.id, matchRef(r.short, matchNumber));
      matchById.set(m.id, m);
    });
  }
  const feeders = computeFeeders(inputs);
  const out = new Map<string, SlotLabels>();
  for (const input of inputs) {
    const match = matchById.get(input.id) as MatchSnapshot;
    const empty = ([1, 2] as const).filter((side) => isPlaceholderName(side === 1 ? match.player1 : match.player2));
    if (empty.length === 0) continue;
    const fed = feeders.get(input.id) ?? [];
    const consolation = stageType === 'single_elimination' && input.bracket === 'finals';
    const labels: SlotLabels = {};
    for (const side of empty) {
      if (match.bye) labels[side] = 'Bye';
      else if (fed.length === 2 && (input.bracket === 'winners' || consolation)) {
        labels[side] = `${consolation ? 'Loser' : 'Winner'} of ${refOf.get(fed[side - 1])}`;
      }
    }
    if (Object.keys(labels).length > 0) out.set(input.id, labels);
  }
  return out;
};
