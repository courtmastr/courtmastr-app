// Pool standings (smart-bracket order). Moved from src/utils/poolStandings.ts (ADR-001 E4).
import type { MatchStatus } from '../scoring/types';
import { groupByDescending } from './leaderboard';

export interface PoolStandingsParticipant {
  registrationId: string;
  participantName: string;
  fallbackOrder?: number;
}

export interface PoolStandingsScore {
  score1: number;
  score2: number;
}

export interface PoolStandingsMatch {
  participant1Id?: string;
  participant2Id?: string;
  winnerId?: string;
  status: MatchStatus | 'completed' | 'walkover';
  scores?: PoolStandingsScore[];
}

export interface PoolStandingsEntry {
  registrationId: string;
  participantName: string;
  fallbackOrder?: number;
  played: number;
  matchesWon: number;
  matchesLost: number;
  matchPoints: number;
  gamesWon: number;
  gamesLost: number;
  gameDifference: number;
  pointsFor: number;
  pointsAgainst: number;
  pointDifference: number;
}

function createEmptyEntry(participant: PoolStandingsParticipant): PoolStandingsEntry {
  return {
    registrationId: participant.registrationId,
    participantName: participant.participantName,
    fallbackOrder: participant.fallbackOrder,
    played: 0,
    matchesWon: 0,
    matchesLost: 0,
    matchPoints: 0,
    gamesWon: 0,
    gamesLost: 0,
    gameDifference: 0,
    pointsFor: 0,
    pointsAgainst: 0,
    pointDifference: 0,
  };
}

function registeredAtToMillis(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (value && typeof value === 'object') {
    if ('toMillis' in value && typeof value.toMillis === 'function') {
      return value.toMillis();
    }
    if ('seconds' in value && typeof value.seconds === 'number') {
      return value.seconds * 1000;
    }
  }
  return 0;
}

function isFinishedMatch(match: PoolStandingsMatch): boolean {
  return (
    (match.status === 'completed' || match.status === 'walkover') &&
    typeof match.winnerId === 'string' &&
    match.winnerId.length > 0
  );
}

/**
 * Statistics-only order (match points, wins, game difference, point difference, games won, then the fallback order).
 * It cannot see head-to-head results: order a pool table with rankPoolStandingsEntries, never with this alone.
 */
export function comparePoolStandingsEntries(a: PoolStandingsEntry, b: PoolStandingsEntry): number {
  if (b.matchPoints !== a.matchPoints) return b.matchPoints - a.matchPoints;
  if (b.matchesWon !== a.matchesWon) return b.matchesWon - a.matchesWon;
  if (b.gameDifference !== a.gameDifference) return b.gameDifference - a.gameDifference;
  if (b.pointDifference !== a.pointDifference) return b.pointDifference - a.pointDifference;
  if (b.gamesWon !== a.gamesWon) return b.gamesWon - a.gamesWon;
  if (a.fallbackOrder !== undefined && b.fallbackOrder !== undefined) {
    return a.fallbackOrder - b.fallbackOrder;
  }
  return a.participantName.localeCompare(b.participantName);
}

const compareFallback = (a: PoolStandingsEntry, b: PoolStandingsEntry): number => {
  if (a.fallbackOrder !== undefined && b.fallbackOrder !== undefined) return a.fallbackOrder - b.fallbackOrder;
  return a.participantName.localeCompare(b.participantName);
};

/** Wins of each entry in the finished matches the entries of `group` played against each other (the mini-league). */
const headToHeadWins = (group: readonly PoolStandingsEntry[], matches: readonly PoolStandingsMatch[]): Map<string, number> => {
  const wins = new Map(group.map((entry) => [entry.registrationId, 0]));
  for (const match of matches) {
    if (!isFinishedMatch(match) || !match.participant1Id || !match.participant2Id) continue;
    if (!wins.has(match.participant1Id) || !wins.has(match.participant2Id)) continue;
    const winnerId = match.winnerId as string;
    if (wins.has(winnerId)) wins.set(winnerId, (wins.get(winnerId) as number) + 1);
  }
  return wins;
};

/**
 * True when every two entries of `group` have a match against each other (finished or not), as in one pool. Entries
 * from different pools never met, so head-to-head cannot rank them: a mini-league would only punish the team that had
 * no match against the others.
 */
const allMetEachOther = (group: readonly PoolStandingsEntry[], matches: readonly PoolStandingsMatch[]): boolean => {
  const ids = new Set(group.map((entry) => entry.registrationId));
  const pairs = new Set<string>();
  for (const match of matches) {
    if (match.status === 'cancelled' || !match.participant1Id || !match.participant2Id) continue;
    if (!ids.has(match.participant1Id) || !ids.has(match.participant2Id)) continue;
    pairs.add([match.participant1Id, match.participant2Id].sort().join('\u0000'));
  }
  return pairs.size === (ids.size * (ids.size - 1)) / 2;
};

/** Tie-breaks after head-to-head, on the overall record: game difference, point difference, games won. */
const AFTER_HEAD_TO_HEAD: readonly ((entry: PoolStandingsEntry) => number)[] = [
  (entry) => entry.gameDifference,
  (entry) => entry.pointDifference,
  (entry) => entry.gamesWon,
];

/**
 * Ranks entries level on match points and wins (BWF round robin): first by wins in the matches among them only (two
 * tied: the winner of their match; three or more: the mini-league), then by game difference, point difference and
 * games won. Every split restarts the procedure for a smaller tied group, so head-to-head decides again between the
 * entries a later step leaves level. Head-to-head applies only to a group whose entries all have a match against each
 * other (one pool); an unfinished match counts as no win. Returns the groups no step can separate, in rank order.
 */
const rankLevelOnWins = <T extends PoolStandingsEntry>(group: T[], matches: readonly PoolStandingsMatch[]): T[][] => {
  if (group.length < 2) return [group];
  const steps: ((entry: T) => number)[] = [...AFTER_HEAD_TO_HEAD];
  if (allMetEachOther(group, matches)) {
    const wins = headToHeadWins(group, matches);
    steps.unshift((entry) => wins.get(entry.registrationId) ?? 0);
  }
  for (const step of steps) {
    const split = groupByDescending(group, step);
    if (split.length > 1) return split.flatMap((part) => rankLevelOnWins(part, matches));
  }
  return [[...group].sort(compareFallback)];
};

/**
 * The order of a pool table, as groups of entries level on every tie-break: match points, wins, head-to-head among
 * the tied, game difference, point difference, games won. A group with more than one entry is a true tie (shown as
 * "=" and, across a qualifying cut, settled by the organizer, PD-3); its order inside is the fallback order.
 * `matches` are the matches the entries play, finished or not: only finished ones count, the others tell which
 * entries meet each other.
 */
export function rankPoolStandingsGroups<T extends PoolStandingsEntry>(entries: readonly T[], matches: readonly PoolStandingsMatch[]): T[][] {
  return groupByDescending([...entries], (entry) => entry.matchPoints)
    .flatMap((byPoints) => groupByDescending(byPoints, (entry) => entry.matchesWon))
    .flatMap((levelOnWins) => rankLevelOnWins(levelOnWins, matches));
}

/** The entries of a pool table in rank order (rankPoolStandingsGroups, flattened). */
export function rankPoolStandingsEntries<T extends PoolStandingsEntry>(entries: readonly T[], matches: readonly PoolStandingsMatch[]): T[] {
  return rankPoolStandingsGroups(entries, matches).flat();
}

export function sortRegistrationsForPoolStandings<T extends { id: string; registeredAt?: unknown }>(
  registrations: T[],
): T[] {
  return registrations
    .map((registration, index) => ({ registration, index }))
    .sort((a, b) => {
      const byRegisteredAt = registeredAtToMillis(b.registration.registeredAt) - registeredAtToMillis(a.registration.registeredAt);
      if (byRegisteredAt !== 0) return byRegisteredAt;
      return a.index - b.index;
    })
    .map(({ registration }) => registration);
}

export function toPoolStandingsParticipants<T extends { id: string; registeredAt?: unknown }>(
  registrations: T[],
  resolveName: (registration: T) => string,
): PoolStandingsParticipant[] {
  return sortRegistrationsForPoolStandings(registrations).map((registration, index) => ({
    registrationId: registration.id,
    participantName: resolveName(registration),
    fallbackOrder: index,
  }));
}

export function buildPoolStandingsEntries(
  participants: PoolStandingsParticipant[],
  matches: PoolStandingsMatch[],
): PoolStandingsEntry[] {
  const standingsMap = new Map<string, PoolStandingsEntry>();

  for (const participant of participants) {
    standingsMap.set(participant.registrationId, createEmptyEntry(participant));
  }

  for (const match of matches) {
    if (!isFinishedMatch(match)) continue;

    const participant1Id = match.participant1Id;
    const participant2Id = match.participant2Id;
    const winnerId = match.winnerId;

    const p1 = participant1Id ? standingsMap.get(participant1Id) : undefined;
    const p2 = participant2Id ? standingsMap.get(participant2Id) : undefined;

    if (p1 && p2) {
      p1.played += 1;
      p2.played += 1;

      let p1Points = 0;
      let p2Points = 0;
      let p1Games = 0;
      let p2Games = 0;

      if (match.status !== 'walkover') {
        for (const score of match.scores ?? []) {
          p1Points += score.score1;
          p2Points += score.score2;

          if (score.score1 > score.score2) {
            p1Games += 1;
          } else if (score.score2 > score.score1) {
            p2Games += 1;
          }
        }
      }

      p1.gamesWon += p1Games;
      p1.gamesLost += p2Games;
      p2.gamesWon += p2Games;
      p2.gamesLost += p1Games;
      p1.gameDifference = p1.gamesWon - p1.gamesLost;
      p2.gameDifference = p2.gamesWon - p2.gamesLost;

      p1.pointsFor += p1Points;
      p1.pointsAgainst += p2Points;
      p2.pointsFor += p2Points;
      p2.pointsAgainst += p1Points;

      if (winnerId === participant1Id) {
        p1.matchesWon += 1;
        p1.matchPoints += 2;
        p2.matchesLost += 1;
        p2.matchPoints += 1;
      } else if (winnerId === participant2Id) {
        p2.matchesWon += 1;
        p2.matchPoints += 2;
        p1.matchesLost += 1;
        p1.matchPoints += 1;
      }

      p1.pointDifference = p1.pointsFor - p1.pointsAgainst;
      p2.pointDifference = p2.pointsFor - p2.pointsAgainst;
      continue;
    }

    if (match.status === 'walkover' && winnerId) {
      const winner = standingsMap.get(winnerId);
      if (winner) {
        winner.played += 1;
        winner.matchesWon += 1;
        winner.matchPoints += 2;
      }
    }
  }

  return rankPoolStandingsEntries(Array.from(standingsMap.values()), matches);
}
