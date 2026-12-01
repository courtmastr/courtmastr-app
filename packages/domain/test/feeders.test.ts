import { describe, expect, it } from 'vitest';
import { computeFeeders, type FeederMatchInput } from '../src';

const ko = (id: string, round: number, matchNumber: number, opts: Partial<FeederMatchInput> = {}): FeederMatchInput => ({
  id,
  scope: 'S1',
  stageId: '0',
  stageType: 'single_elimination',
  bracket: 'winners',
  round,
  matchNumber,
  ...opts,
});

describe('computeFeeders (T-09)', () => {
  it('feeds an elimination round from the pair of matches before it', () => {
    const feeders = computeFeeders([
      ko('qf1', 1, 1), ko('qf2', 1, 2), ko('qf3', 1, 3), ko('qf4', 1, 4),
      ko('sf1', 2, 1), ko('sf2', 2, 2),
      ko('f', 3, 1),
      ko('3rd', 1, 1, { bracket: 'finals' }),
    ]);
    expect(feeders.get('qf1')).toBeUndefined();
    expect(feeders.get('sf1')).toEqual(['qf1', 'qf2']);
    expect(feeders.get('sf2')).toEqual(['qf3', 'qf4']);
    expect(feeders.get('f')).toEqual(['sf1', 'sf2']);
    expect(feeders.get('3rd')).toEqual(['sf1', 'sf2']);
  });

  it('gives round-robin matches no feeders and never crosses scopes', () => {
    const feeders = computeFeeders([
      ko('p1', 1, 1, { stageType: 'round_robin' }),
      ko('p2', 2, 1, { stageType: 'round_robin' }),
      ko('a-sf', 1, 1, { scope: 'A' }),
      ko('b-f', 2, 1, { scope: 'B' }),
    ]);
    expect(feeders.size).toBe(0);
  });

  it('links a double-elimination bracket: losers from winners, grand final from both, reset from the grand final', () => {
    const de = (id: string, bracket: FeederMatchInput['bracket'], round: number, n: number) =>
      ko(id, round, n, { stageType: 'double_elimination', bracket });
    const feeders = computeFeeders([
      de('w1a', 'winners', 1, 1), de('w1b', 'winners', 1, 2), de('w1c', 'winners', 1, 3), de('w1d', 'winners', 1, 4),
      de('w2a', 'winners', 2, 1), de('w2b', 'winners', 2, 2),
      de('w3', 'winners', 3, 1),
      de('l1a', 'losers', 1, 1), de('l1b', 'losers', 1, 2),
      de('l2a', 'losers', 2, 1), de('l2b', 'losers', 2, 2),
      de('l3', 'losers', 3, 1),
      de('l4', 'losers', 4, 1),
      de('gf', 'finals', 1, 1), de('gf2', 'finals', 2, 1),
    ]);
    expect(feeders.get('l1a')).toEqual(['w1a', 'w1b']);
    expect(feeders.get('l2a')).toEqual(['l1a', 'w2a', 'w2b']);
    expect(feeders.get('l3')).toEqual(['l2a', 'l2b']);
    expect(feeders.get('l4')).toEqual(['l3', 'w3']);
    expect(feeders.get('gf')).toEqual(['w3', 'l4']);
    expect(feeders.get('gf2')).toEqual(['gf']);
  });
});

