import { describe, expect, it } from 'vitest';
import {
  BADMINTON_CONFIG,
  checkPoint,
  collectDownstreamMatchIds,
  completeCurrentGame,
  finalizeGameScores,
  formatScoreLine,
  gamesWon,
  isGameCompletable,
  orderRegistrationsForPool,
  rngSeedFromString,
  SeededRng,
  sortRegistrationsBySeed,
  type GameScore,
} from '../src';

const cfg = { ...BADMINTON_CONFIG };

describe('finalizeGameScores', () => {
  it('computes completion and the winner server-side', () => {
    const out = finalizeGameScores(
      [
        { gameNumber: 2, score1: 19, score2: 21 },
        { gameNumber: 1, score1: 21, score2: 15 },
        { gameNumber: 3, score1: 30, score2: 29 },
      ],
      'a',
      'b',
      cfg,
    );
    expect(out.error).toBeUndefined();
    expect(out.winnerId).toBe('a');
    expect(out.games.map((g) => g.winnerId)).toEqual(['a', 'b', 'a']);
  });

  it('rejects invalid scores, gaps and games after the decider', () => {
    expect(finalizeGameScores([{ gameNumber: 1, score1: 21, score2: 20 }], 'a', 'b', cfg).error?.code).toBe('INVALID_GAME_SCORE');
    expect(finalizeGameScores([{ gameNumber: 2, score1: 21, score2: 10 }], 'a', 'b', cfg).error?.code).toBe('GAME_NUMBERING');
    expect(
      finalizeGameScores(
        [
          { gameNumber: 1, score1: 21, score2: 10 },
          { gameNumber: 2, score1: 21, score2: 10 },
          { gameNumber: 3, score1: 21, score2: 10 },
        ],
        'a',
        'b',
        cfg,
      ).error?.code,
    ).toBe('GAMES_AFTER_DECIDED');
    expect(finalizeGameScores([{ gameNumber: 1, score1: 5, score2: 3 }], 'a', 'b', cfg, { allowTrailingIncomplete: true }).games[0].isComplete).toBe(false);
  });
});

describe('point and game rules', () => {
  const game = (score1: number, score2: number): GameScore => ({ gameNumber: 1, score1, score2, isComplete: false });
  it('never lets a point pass a decided game or an undo go below zero', () => {
    expect(checkPoint(game(0, 0), 'participant1', -1, cfg)).toMatchObject({ ok: false, code: 'SCORE_NEGATIVE' });
    expect(checkPoint(game(21, 19), 'participant2', 1, cfg)).toMatchObject({ ok: false, code: 'GAME_COMPLETABLE' });
    expect(checkPoint(game(20, 20), 'participant1', 1, cfg)).toEqual({ ok: true });
    expect(checkPoint(game(21, 19), 'participant1', -1, cfg)).toEqual({ ok: true });
    expect(isGameCompletable(game(29, 30), cfg)).toBe(true);
  });

  it('completes the current game and detects the match winner', () => {
    const one = completeCurrentGame([game(21, 10)], 'a', 'b', cfg);
    expect(one).toMatchObject({ gameWinnerId: 'a', matchWinnerId: undefined });
    const two = completeCurrentGame([...(one?.games ?? []), { gameNumber: 2, score1: 21, score2: 5, isComplete: false }], 'a', 'b', cfg);
    expect(two?.matchWinnerId).toBe('a');
    expect(gamesWon(two?.games ?? [], 'a', 'b')).toEqual({ score1: 2, score2: 0 });
    expect(formatScoreLine(two?.games ?? [])).toBe('21-10, 21-5');
    expect(completeCurrentGame([game(20, 19)], 'a', 'b', cfg)).toBeNull();
  });
});

describe('bracket helpers', () => {
  it('walks only the downstream subtree', () => {
    const links: Record<string, string[]> = { m1: ['m5'], m2: ['m5'], m5: ['m7'], m7: [], m3: ['m6'] };
    expect(collectDownstreamMatchIds('m1', (id) => links[id] ?? [])).toEqual(['m5', 'm7']);
    expect(collectDownstreamMatchIds('m7', (id) => links[id] ?? [])).toEqual([]);
  });

  it('orders seeded registrations first and is reproducible with an rng seed', () => {
    const regs = [{ id: 'r1' }, { id: 'r2', seed: 2 }, { id: 'r3' }, { id: 'r4', seed: 1 }, { id: 'r5' }];
    const a = sortRegistrationsBySeed(regs, new SeededRng(rngSeedFromString('x')));
    const b = sortRegistrationsBySeed(regs, new SeededRng(rngSeedFromString('x')));
    expect(a.slice(0, 2).map((r) => r.id)).toEqual(['r4', 'r2']);
    expect(a.map((r) => r.id)).toEqual(b.map((r) => r.id));
    const tiers = orderRegistrationsForPool(a, 'random_in_tiers', 2, new SeededRng(1));
    expect(new Set(tiers.slice(0, 2).map((r) => r.id))).toEqual(new Set(['r4', 'r2']));
    expect(orderRegistrationsForPool(a, 'serpentine', 2, new SeededRng(1))).toEqual(a);
  });
});
