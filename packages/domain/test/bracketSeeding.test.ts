import { describe, expect, it } from 'vitest';
import {
  calculatePoolGroupCount,
  convertBracketsStatus,
  createSeedingArray,
  createSeedingArrayWithExistingOrder,
  createSeedingFromParticipantIds,
  createSequentialSeeding,
  resolveWinnerRegistrationId,
  toNumberId,
} from '../src';

describe('bracket seeding helpers', () => {
  it('pads elimination seeding to the next power of two with BYEs', () => {
    expect(createSeedingArray(5)).toEqual([1, 2, 3, 4, 5, null, null, null]);
    expect(createSeedingArray(1)).toEqual([1, null]);
    expect(createSeedingFromParticipantIds([7, 3, 9])).toEqual([7, 3, 9, null]);
  });

  it('reports the seeding through an injected logger only', () => {
    const lines: unknown[][] = [];
    createSeedingArray(3, { debug: (...args: unknown[]) => lines.push(args), warn: () => {} });
    expect(lines).toHaveLength(2);
  });

  it('keeps existing order and trims to an explicit bracket size', () => {
    expect(createSeedingArrayWithExistingOrder([4, 2, 8])).toEqual([4, 2, 8, null]);
    expect(createSeedingArrayWithExistingOrder([4, 2, 8, 6, 1], 4)).toEqual([4, 2, 8, 6]);
    expect(createSequentialSeeding(3)).toEqual([1, 2, 3]);
  });

  it('computes pool group counts with a default pool size of 4', () => {
    expect(calculatePoolGroupCount(10)).toBe(3);
    expect(calculatePoolGroupCount(10, 5)).toBe(2);
    expect(calculatePoolGroupCount(3, 1)).toBe(1);
    expect(calculatePoolGroupCount(0)).toBe(1);
  });
});

describe('brackets-manager mapping', () => {
  it('maps numeric bracket status to operational status', () => {
    expect([0, 1, 2, 3, 4, 9].map(convertBracketsStatus)).toEqual([
      'ready', 'ready', 'ready', 'in_progress', 'completed', 'ready',
    ]);
  });

  it('parses numeric ids defensively', () => {
    expect(toNumberId('12')).toBe(12);
    expect(toNumberId('x')).toBeNull();
    expect(toNumberId(null)).toBeNull();
  });

  it('resolves the winner registration id via participant id (participant.name mapping)', () => {
    const map = new Map([[1, 'reg-a'], [2, 'reg-b']]);
    expect(resolveWinnerRegistrationId({ opponent1: { id: 1, result: 'win' }, opponent2: { id: 2 } }, map)).toBe('reg-a');
    expect(resolveWinnerRegistrationId({ opponent1: { id: '1' }, opponent2: { id: '2', result: 'win' } }, map)).toBe('reg-b');
    expect(resolveWinnerRegistrationId({ opponent1: { id: 1, result: 'win' }, opponent2: null }, map)).toBeUndefined();
    expect(resolveWinnerRegistrationId({ opponent1: { id: 1 }, opponent2: { id: 2 } }, map)).toBeUndefined();
  });
});
