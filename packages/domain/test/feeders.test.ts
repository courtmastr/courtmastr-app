import { describe, expect, it } from 'vitest';
import { computeEpochs, computeFeeders, scheduleTimes, type FeederMatchInput, type SchedulableMatch } from '../src';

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

describe('scheduleTimes with feeders (T-09)', () => {
  const config = {
    startTime: new Date('2026-11-28T15:45:00Z'),
    matchDurationMinutes: 30,
    bufferMinutes: 5,
    concurrency: 4,
    minRestTimeMinutes: 15,
  };
  const at = (plan: ReturnType<typeof scheduleTimes>, id: string) => plan.planned.find((p) => p.matchId === id)!;

  it('never plans a semi-final or final at or before its feeders, and uses the free courts', () => {
    // A four-team knockout: two semi-finals with players, a TBD final (the T-09 report: all at 15:45).
    const matches: SchedulableMatch[] = [
      { id: 'f', round: 2, matchNumber: 1, feederIds: ['sf1', 'sf2'] },
      { id: 'sf1', round: 1, matchNumber: 1, participant1Id: 'a', participant2Id: 'b' },
      { id: 'sf2', round: 1, matchNumber: 2, participant1Id: 'c', participant2Id: 'd' },
    ];
    const plan = scheduleTimes(computeEpochs(matches), config);
    expect(plan.unscheduled).toEqual([]);
    expect(at(plan, 'sf1').plannedStartAt.toISOString()).toBe('2026-11-28T15:45:00.000Z');
    expect(at(plan, 'sf2').plannedStartAt.toISOString()).toBe('2026-11-28T15:45:00.000Z');
    // Semi-finals end 16:15, plus 15 min rest.
    expect(at(plan, 'f').plannedStartAt.toISOString()).toBe('2026-11-28T16:30:00.000Z');
    expect(plan.stats.waitedForFeeders).toBe(1);
  });

  it('waits for a feeder that is on court now (known end time)', () => {
    const plan = scheduleTimes(
      [{ id: 'f', round: 2, matchNumber: 1, feederIds: ['sf-on-court'] }],
      { ...config, knownEndTimes: new Map([['sf-on-court', new Date('2026-11-28T16:05:00Z')]]) },
    );
    expect(at(plan, 'f').plannedStartAt.toISOString()).toBe('2026-11-28T16:20:00.000Z');
  });

  it('leaves a match unplaced when a feeder could not be placed before the end of the day', () => {
    const plan = scheduleTimes(
      [
        { id: 'sf1', round: 1, matchNumber: 1, participant1Id: 'a', participant2Id: 'b' },
        { id: 'f', round: 2, matchNumber: 1, feederIds: ['sf1'] },
      ],
      { ...config, endTime: new Date('2026-11-28T16:00:00Z') },
    );
    expect(plan.planned).toEqual([]);
    expect(plan.unscheduled.map((u) => u.matchId)).toEqual(['sf1', 'f']);
  });

  it('plans a feeder first even when the scheduler would otherwise reach the dependent first', () => {
    const plan = scheduleTimes(
      [
        { id: 'f', round: 1, matchNumber: 1, schedulingEpoch: 0, feederIds: ['sf'] },
        { id: 'sf', round: 1, matchNumber: 2, schedulingEpoch: 3, participant1Id: 'a', participant2Id: 'b' },
      ],
      config,
    );
    expect(at(plan, 'f').plannedStartAt.getTime()).toBeGreaterThan(at(plan, 'sf').plannedEndAt.getTime());
  });
});
