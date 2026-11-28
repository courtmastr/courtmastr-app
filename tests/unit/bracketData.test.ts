// #129: the real pool stored-shape mapper (the pool-leveling flow tests mock it). The pool stage is found by the
// category's poolStageId whether it arrives as the string "0", the number 0 (falsy) or an opaque string id.
import { describe, expect, it } from 'vitest';
import { toPoolStoredShapes, type ApiBracket } from '@/features/brackets/utils/bracketData';

type ApiMatch = ApiBracket['matches'][number];

const match = (fields: Partial<ApiMatch> & Pick<ApiMatch, 'id' | 'round' | 'matchNumber' | 'status'>): ApiMatch => ({
  tournamentId: 't1',
  categoryId: 'c1',
  scores: [],
  version: 1,
  createdAt: '2026-11-27T00:00:00.000Z',
  updatedAt: '2026-11-27T00:00:00.000Z',
  ...fields,
});

/**
 * Two round-robin stages (the pool stage is listed second, so the round_robin fallback would pick the wrong one)
 * plus an elimination stage. Pool stage: two groups, one round each, one match per group.
 */
const bracketWith = (ids: { pool: string; other: string; elim: string; groups: [string, string]; rounds: [string, string] }): ApiBracket => ({
  tournamentId: 't1',
  categoryId: 'c1',
  stages: [
    { id: ids.other, type: 'round_robin', number: 1 },
    { id: ids.pool, type: 'round_robin', number: 2 },
    { id: ids.elim, type: 'single_elimination', number: 3 },
  ],
  groups: [
    { id: ids.groups[0], stageId: ids.pool, number: 1 },
    { id: ids.groups[1], stageId: ids.pool, number: 2 },
    { id: '90', stageId: ids.other, number: 1 },
  ],
  rounds: [
    { id: ids.rounds[0], stageId: ids.pool, groupId: ids.groups[0], number: 1 },
    { id: ids.rounds[1], stageId: ids.pool, groupId: ids.groups[1], number: 1 },
    { id: '91', stageId: ids.other, groupId: '90', number: 1 },
  ],
  participants: [
    { id: '0', registrationId: 'reg-a' },
    { id: '1', registrationId: 'reg-b' },
    { id: '2', registrationId: 'reg-c' },
    { id: '3', registrationId: 'reg-d' },
  ],
  matches: [
    match({
      id: 'm-pool-1',
      bracketMatchId: '10',
      stageId: ids.pool,
      groupId: ids.groups[0],
      round: 1,
      matchNumber: 1,
      status: 'completed',
      participant1Id: 'reg-a',
      participant2Id: 'reg-b',
      winnerId: 'reg-a',
      scores: [{ gameNumber: 1, score1: 21, score2: 10, isComplete: true, winnerId: 'reg-a' }],
    }),
    match({ id: 'm-pool-2', bracketMatchId: '11', stageId: ids.pool, groupId: ids.groups[1], round: 1, matchNumber: 1, status: 'scheduled', participant1Id: 'reg-c', participant2Id: 'reg-d' }),
    match({ id: 'm-other', bracketMatchId: '20', stageId: ids.other, groupId: '90', round: 1, matchNumber: 1, status: 'scheduled', participant1Id: 'reg-a', participant2Id: 'reg-c' }),
    match({ id: 'm-elim', bracketMatchId: '30', stageId: ids.elim, round: 1, matchNumber: 1, status: 'scheduled', participant1Id: 'reg-a', participant2Id: 'reg-d' }),
  ],
});

const numericBracket = (): ApiBracket => bracketWith({ pool: '0', other: '5', elim: '1', groups: ['0', '1'], rounds: ['0', '1'] });

const expectPoolShapes = (shapes: ReturnType<typeof toPoolStoredShapes>): void => {
  expect(shapes).not.toBeNull();
  // Only the pool stage's matches, in the brackets-manager stored shape.
  expect(shapes?.matches.map((m) => m.id)).toEqual([10, 11]);
  expect(shapes?.matches[0]).toMatchObject({ opponent1: { id: 0, result: 'win' }, opponent2: { id: 1, result: 'loss' }, status: 4 });
  expect(shapes?.matches[1]).toMatchObject({ opponent1: { id: 2 }, opponent2: { id: 3 }, status: 2 });
  expect(shapes?.matches[1].opponent1).not.toHaveProperty('result');
  expect(shapes?.groups).toHaveLength(2);
  expect(shapes?.rounds).toHaveLength(2);
  expect([...(shapes?.participantById.entries() ?? [])]).toEqual([
    [0, 'reg-a'],
    [1, 'reg-b'],
    [2, 'reg-c'],
    [3, 'reg-d'],
  ]);
  expect([...(shapes?.scoresByMatchId.keys() ?? [])]).toEqual(['10', '11']);
  expect(shapes?.scoresByMatchId.get('10')).toMatchObject({ status: 'completed', winnerId: 'reg-a', scores: [{ score1: 21, score2: 10, isComplete: true }] });
};

describe('toPoolStoredShapes (#129)', () => {
  it('finds the pool stage by the string id "0"', () => {
    const shapes = toPoolStoredShapes(numericBracket(), '0');
    expectPoolShapes(shapes);
    expect(shapes?.matches.every((m) => m.stage_id === 0)).toBe(true);
    expect(shapes?.matches.map((m) => [m.group_id, m.round_id])).toEqual([
      [0, 0],
      [1, 1],
    ]);
    expect(shapes?.groups).toEqual([
      { id: 0, number: 1 },
      { id: 1, number: 2 },
    ]);
    expect(shapes?.rounds).toEqual([
      { id: 0, group_id: 0 },
      { id: 1, group_id: 1 },
    ]);
  });

  it('finds the pool stage by the number 0 (falsy), not the first round-robin stage', () => {
    const shapes = toPoolStoredShapes(numericBracket(), 0);
    expectPoolShapes(shapes);
    expect(shapes?.matches.every((m) => m.stage_id === 0)).toBe(true);
  });

  it('finds the pool stage by an opaque string id and keeps its groups and rounds apart', () => {
    const bracket = bracketWith({ pool: 'stg_pool', other: 'stg_other', elim: 'stg_elim', groups: ['7', '8'], rounds: ['17', '18'] });
    const shapes = toPoolStoredShapes(bracket, 'stg_pool');
    expectPoolShapes(shapes);
    expect(shapes?.matches.map((m) => [m.group_id, m.round_id])).toEqual([
      [7, 17],
      [8, 18],
    ]);
    expect(shapes?.groups.map((g) => g.id)).toEqual([7, 8]);
    expect(shapes?.rounds).toEqual([
      { id: 17, group_id: 7 },
      { id: 18, group_id: 8 },
    ]);
  });

  it('returns null for an unknown stage id and falls back to the first round-robin stage without one', () => {
    expect(toPoolStoredShapes(numericBracket(), 'missing')).toBeNull();
    expect(toPoolStoredShapes(numericBracket(), undefined)?.matches.map((m) => m.id)).toEqual([20]);
  });
});
