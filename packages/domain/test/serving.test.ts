import { describe, expect, it } from 'vitest';
import {
  BADMINTON_CONFIG,
  formatResultLine,
  hasPlayStarted,
  isDecidingGame,
  nextGameAnchor,
  pointCues,
  reachedInterval,
  reconcileRallies,
  serveState,
  type GameScore,
  type RallySide,
} from '../src';

const A: RallySide = 'participant1';
const B: RallySide = 'participant2';
const start = { score1: 0, score2: 0, server: A, serverPlayer: 0 as const };

describe('serveState (singles)', () => {
  it('serves from the right on an even score and the rally winner serves next', () => {
    expect(serveState(start, [])).toMatchObject({ servingSide: A, court: 'right' });
    expect(serveState(start, [A])).toMatchObject({ servingSide: A, court: 'left', score1: 1 });
    expect(serveState(start, [A, B])).toMatchObject({ servingSide: B, court: 'left', score2: 1 });
    expect(serveState(start, [A, B, B])).toMatchObject({ servingSide: B, court: 'right' });
  });
});

describe('serveState (doubles rotation)', () => {
  it('keeps the server and swaps courts on a won serve; the receivers serve from the court of their score', () => {
    // A0 serves from the right; B0 receives in the right court.
    const s1 = serveState(start, [A]);
    expect(s1).toMatchObject({ servingSide: A, serverPlayer: 0, court: 'left' });
    expect(s1.rightCourtPlayer).toEqual({ participant1: 1, participant2: 0 });
    // B wins: B has 1 (odd), so the B player in the left court (B1) serves.
    const s2 = serveState(start, [A, B]);
    expect(s2).toMatchObject({ servingSide: B, serverPlayer: 1, court: 'left' });
    // B wins again: B1 moves to the right and serves again.
    expect(serveState(start, [A, B, B])).toMatchObject({ servingSide: B, serverPlayer: 1, court: 'right' });
    // A wins back at 1-2: A has 2 (even), so the A player in the right court (A1, after the swap) serves.
    expect(serveState(start, [A, B, B, A])).toMatchObject({ servingSide: A, serverPlayer: 1, court: 'right' });
  });

  it('starts the next game with the game winner serving from the right', () => {
    const end = serveState(start, [A, B, B]);
    expect(serveState(nextGameAnchor(end, B), [])).toMatchObject({ servingSide: B, serverPlayer: end.rightCourtPlayer.participant2, court: 'right' });
  });
});

describe('reconcileRallies', () => {
  it('drops rallies undone elsewhere and appends points from another device', () => {
    expect(reconcileRallies(start, [A, B, A], 1, 1)).toEqual([A, B]);
    expect(reconcileRallies(start, [A], 2, 1)).toEqual([A, A, B]);
    expect(reconcileRallies({ score1: 3, score2: 0 }, [], 1, 0)).toBeNull();
  });
});

describe('pointCues and the interval', () => {
  const g = (score1: number, score2: number, gameNumber = 1, isComplete = false, winnerId?: string): GameScore => ({ gameNumber, score1, score2, isComplete, winnerId });
  it('flags game point, match point and both sides at 29-29', () => {
    expect(pointCues([g(20, 18)], 'a', 'b', BADMINTON_CONFIG)).toEqual([{ side: A, kind: 'game' }]);
    expect(pointCues([g(21, 15, 1, true, 'a'), g(20, 18, 2)], 'a', 'b', BADMINTON_CONFIG)).toEqual([{ side: A, kind: 'match' }]);
    expect(pointCues([g(29, 29)], 'a', 'b', BADMINTON_CONFIG)).toHaveLength(2);
    expect(pointCues([g(21, 19)], 'a', 'b', BADMINTON_CONFIG)).toEqual([]);
    expect(pointCues([g(10, 3)], 'a', 'b', BADMINTON_CONFIG)).toEqual([]);
  });

  it('fires once when the leader first reaches 11', () => {
    expect(reachedInterval({ score1: 10, score2: 8 }, { score1: 11, score2: 8 }, BADMINTON_CONFIG)).toBe(true);
    expect(reachedInterval({ score1: 11, score2: 10 }, { score1: 11, score2: 11 }, BADMINTON_CONFIG)).toBe(false);
    expect(isDecidingGame(3, BADMINTON_CONFIG)).toBe(true);
    expect(isDecidingGame(2, BADMINTON_CONFIG)).toBe(false);
  });
});

describe('formatResultLine', () => {
  it('marks retirements and walkovers', () => {
    const games: GameScore[] = [
      { gameNumber: 1, score1: 21, score2: 18, isComplete: true, winnerId: 'a' },
      { gameNumber: 2, score1: 11, score2: 9, isComplete: false },
    ];
    expect(formatResultLine(games, 'retired')).toBe('21-18, 11-9 ret.');
    expect(formatResultLine([], 'walkover')).toBe('W/O');
    expect(formatResultLine(games)).toBe('21-18, 11-9');
    expect(hasPlayStarted([{ gameNumber: 1, score1: 0, score2: 0, isComplete: false }])).toBe(false);
    expect(hasPlayStarted(games)).toBe(true);
  });
});
