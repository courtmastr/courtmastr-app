import { describe, expect, it } from 'vitest';
import {
  buildPoolStandingsEntries,
  comparePoolStandingsEntries,
  rankPoolStandingsEntries,
  rankPoolStandingsGroups,
  sortRegistrationsForPoolStandings,
  toPoolStandingsParticipants,
  type PoolStandingsEntry,
  type PoolStandingsMatch,
  type PoolStandingsParticipant,
} from '../src';

const makeEntry = (
  registrationId: string,
  overrides: Partial<PoolStandingsEntry> = {}
): PoolStandingsEntry => ({
  registrationId,
  participantName: registrationId,
  played: 3,
  matchesWon: 3,
  matchesLost: 0,
  matchPoints: 6,
  gamesWon: 6,
  gamesLost: 0,
  gameDifference: 6,
  pointsFor: 90,
  pointsAgainst: 59,
  pointDifference: 31,
  ...overrides,
});

describe('poolStandings', () => {
  it('prefers game difference before point difference', () => {
    const higherGameDiff = makeEntry('reg-1', {
      gameDifference: 6,
      pointDifference: 31,
      pointsFor: 90,
      pointsAgainst: 59,
    });
    const higherPointDiff = makeEntry('reg-2', {
      gameDifference: 5,
      pointDifference: 105,
      pointsFor: 105,
      pointsAgainst: 0,
    });

    const sorted = [higherPointDiff, higherGameDiff].sort(comparePoolStandingsEntries);

    expect(sorted.map((entry) => entry.registrationId)).toEqual(['reg-1', 'reg-2']);
  });

  it('counts games, points, and walkovers using the smart-bracket standings rules', () => {
    const standings = buildPoolStandingsEntries(
      [
        { registrationId: 'reg-1', participantName: 'Alpha' },
        { registrationId: 'reg-2', participantName: 'Bravo' },
        { registrationId: 'reg-3', participantName: 'Charlie' },
      ],
      [
        {
          participant1Id: 'reg-1',
          participant2Id: 'reg-2',
          winnerId: 'reg-1',
          status: 'completed',
          scores: [
            { score1: 21, score2: 18 },
            { score1: 21, score2: 19 },
          ],
        },
        {
          participant1Id: 'reg-1',
          participant2Id: undefined,
          winnerId: 'reg-1',
          status: 'walkover',
          scores: [],
        },
      ]
    );

    expect(standings[0]).toMatchObject({
      registrationId: 'reg-1',
      played: 2,
      matchesWon: 2,
      matchesLost: 0,
      matchPoints: 4,
      gamesWon: 2,
      gamesLost: 0,
      gameDifference: 2,
      pointsFor: 42,
      pointsAgainst: 37,
      pointDifference: 5,
    });

    expect(standings[1]).toMatchObject({
      registrationId: 'reg-2',
      played: 1,
      matchesWon: 0,
      matchesLost: 1,
      matchPoints: 1,
      gamesWon: 0,
      gamesLost: 2,
      gameDifference: -2,
      pointsFor: 37,
      pointsAgainst: 42,
      pointDifference: -5,
    });

    expect(standings[2]).toMatchObject({
      registrationId: 'reg-3',
      played: 0,
      matchesWon: 0,
      matchesLost: 0,
      matchPoints: 0,
      gamesWon: 0,
      gamesLost: 0,
      gameDifference: 0,
      pointDifference: 0,
    });
  });

  it('uses registeredAt-desc fallback order when all pool metrics are tied', () => {
    const participants = toPoolStandingsParticipants(
      [
        { id: 'reg-baker', registeredAt: new Date('2026-04-18T10:00:00.000Z') },
        { id: 'reg-harris', registeredAt: new Date('2026-04-18T10:05:00.000Z') },
      ],
      (registration) => registration.id,
    );

    const standings = buildPoolStandingsEntries(participants, []);

    expect(standings.map((entry) => entry.registrationId)).toEqual(['reg-harris', 'reg-baker']);
  });

  it('sorts raw registrations into the same fallback order used by smart-bracket standings', () => {
    const registrations = sortRegistrationsForPoolStandings([
      { id: 'reg-1', registeredAt: new Date('2026-04-18T10:00:00.000Z') },
      { id: 'reg-2', registeredAt: new Date('2026-04-18T10:05:00.000Z') },
      { id: 'reg-3', registeredAt: new Date('2026-04-18T10:05:00.000Z') },
    ]);

    expect(registrations.map((registration) => registration.id)).toEqual(['reg-2', 'reg-3', 'reg-1']);
  });
});

// #285 (design review item 9): wins, then head-to-head among the tied, then game difference, then point difference.
describe('pool table order with head-to-head', () => {
  const players = (...ids: string[]): PoolStandingsParticipant[] => ids.map((id, index) => ({ registrationId: id, participantName: id, fallbackOrder: index }));
  /** A finished match won by `winner`, games given as [winner points, loser points]. */
  const beat = (winner: string, loser: string, games: [number, number][]): PoolStandingsMatch => ({
    participant1Id: winner,
    participant2Id: loser,
    winnerId: winner,
    status: 'completed',
    scores: games.map(([w, l]) => ({ score1: w, score2: l })),
  });
  const twoNil: [number, number][] = [[21, 10], [21, 10]];
  const twoOne: [number, number][] = [[21, 19], [19, 21], [21, 19]];
  const order = (participants: PoolStandingsParticipant[], matches: PoolStandingsMatch[]): string[] =>
    buildPoolStandingsEntries(participants, matches).map((e) => e.registrationId);

  it('two tied on wins: the winner of their match ranks higher, even with the worse game difference', () => {
    const matches = [
      beat('A', 'B', twoOne),
      beat('C', 'A', twoOne),
      beat('A', 'D', twoOne),
      beat('B', 'C', twoNil),
      beat('B', 'D', twoNil),
      beat('D', 'C', twoNil),
    ];
    const [a, b] = buildPoolStandingsEntries(players('A', 'B', 'C', 'D'), matches);
    expect([a.registrationId, b.registrationId]).toEqual(['A', 'B']);
    expect(a.matchesWon).toBe(b.matchesWon);
    expect(b.gameDifference).toBeGreaterThan(a.gameDifference);
    // The statistics-only comparator alone would have put B first.
    expect([a, b].sort(comparePoolStandingsEntries)[0].registrationId).toBe('B');
  });

  it('three tied in a circle: the mini-league is level, so game difference decides', () => {
    const matches = [
      beat('A', 'B', twoNil),
      beat('B', 'C', twoOne),
      beat('C', 'A', twoOne),
      beat('A', 'D', twoNil),
      beat('B', 'D', twoNil),
      beat('C', 'D', twoNil),
    ];
    // Each of A, B, C won two (one in the mini-league). Game difference: A +3, C +2, B +1.
    expect(order(players('A', 'B', 'C', 'D'), matches)).toEqual(['A', 'C', 'B', 'D']);
  });

  it('three tied: the mini-league of their matches separates all three, before game difference', () => {
    const matches = [
      beat('A', 'B', twoOne),
      beat('A', 'C', twoOne),
      beat('B', 'C', twoOne),
      beat('D', 'A', twoNil),
      beat('E', 'A', twoNil),
      beat('B', 'D', twoOne),
      beat('E', 'B', twoOne),
      beat('C', 'D', twoNil),
      beat('C', 'E', twoNil),
      beat('E', 'D', twoNil),
    ];
    const standings = buildPoolStandingsEntries(players('A', 'B', 'C', 'D', 'E'), matches);
    expect(standings.map((e) => e.registrationId)).toEqual(['E', 'A', 'B', 'C', 'D']);
    const byId = new Map(standings.map((e) => [e.registrationId, e]));
    // A, B and C each won two; game difference alone would have reversed them (C +2, B 0, A -2).
    expect(['A', 'B', 'C'].map((id) => byId.get(id)?.matchesWon)).toEqual([2, 2, 2]);
    expect(['A', 'B', 'C'].map((id) => byId.get(id)?.gameDifference)).toEqual([-2, 0, 2]);
  });

  it('an unfinished head-to-head match decides nothing: game difference decides', () => {
    const matches: PoolStandingsMatch[] = [
      beat('A', 'C', twoOne),
      beat('B', 'C', twoNil),
      { participant1Id: 'A', participant2Id: 'B', winnerId: 'A', status: 'in_progress', scores: [{ score1: 21, score2: 5 }] },
    ];
    expect(order(players('A', 'B', 'C'), matches)).toEqual(['B', 'A', 'C']);
  });

  it('keeps entries level on every tie-break in one group (a true tie) and separates the rest', () => {
    const matches = [beat('A', 'C', twoNil), beat('B', 'D', twoNil)];
    const entries = buildPoolStandingsEntries(players('A', 'B', 'C', 'D'), matches);
    expect(rankPoolStandingsGroups(entries, matches).map((g) => g.map((e) => e.registrationId))).toEqual([['A', 'B'], ['C', 'D']]);
    expect(rankPoolStandingsEntries(entries, matches).map((e) => e.registrationId)).toEqual(['A', 'B', 'C', 'D']);
  });
});
