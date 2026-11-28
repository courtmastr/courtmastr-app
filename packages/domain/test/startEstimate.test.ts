import { describe, expect, it } from 'vitest';
import { averageMatchMinutes, estimateMatchStart, type StartEstimateInput } from '../src';

const NOW = Date.parse('2026-12-05T10:00:00.000Z');
const input = (overrides: Partial<StartEstimateInput> = {}): StartEstimateInput => ({
  status: 'scheduled',
  queueRank: 1,
  usableCourts: 4,
  freeCourts: 0,
  averageMatchMinutes: 20,
  plannedStartAt: null,
  nowMs: NOW,
  ...overrides,
});

describe('estimateMatchStart', () => {
  it('starts now when the match is on its court or a court is free for its rank', () => {
    expect(estimateMatchStart(input({ status: 'ready', queueRank: null }))).toBe('2026-12-05T10:00:00.000Z');
    expect(estimateMatchStart(input({ queueRank: 2, freeCourts: 2 }))).toBe('2026-12-05T10:00:00.000Z');
  });

  it('waits half a match for the first round and a full match per further round', () => {
    // rank 1..4 on 4 busy courts: first round, 10 min; rank 5..8: 30 min; rank 9: 50 min.
    expect(estimateMatchStart(input({ queueRank: 1 }))).toBe('2026-12-05T10:10:00.000Z');
    expect(estimateMatchStart(input({ queueRank: 4 }))).toBe('2026-12-05T10:10:00.000Z');
    expect(estimateMatchStart(input({ queueRank: 5 }))).toBe('2026-12-05T10:30:00.000Z');
    expect(estimateMatchStart(input({ queueRank: 9 }))).toBe('2026-12-05T10:50:00.000Z');
    // one free court absorbs rank 1; rank 2 is then the first of the next round
    expect(estimateMatchStart(input({ queueRank: 2, freeCourts: 1 }))).toBe('2026-12-05T10:10:00.000Z');
  });

  it('treats zero usable courts as one and keeps a later published plan', () => {
    expect(estimateMatchStart(input({ usableCourts: 0, queueRank: 2 }))).toBe('2026-12-05T10:30:00.000Z');
    expect(estimateMatchStart(input({ queueRank: 1, plannedStartAt: '2026-12-05T11:00:00.000Z' }))).toBe('2026-12-05T11:00:00.000Z');
    expect(estimateMatchStart(input({ queueRank: 1, plannedStartAt: '2026-12-05T09:00:00.000Z' }))).toBe('2026-12-05T10:10:00.000Z');
  });

  it('falls back to the plan outside the queue and has no estimate for live or final matches', () => {
    expect(estimateMatchStart(input({ queueRank: null, plannedStartAt: '2026-12-05T12:00:00Z' }))).toBe('2026-12-05T12:00:00.000Z');
    expect(estimateMatchStart(input({ queueRank: null }))).toBeNull();
    for (const status of ['in_progress', 'completed', 'walkover', 'cancelled'] as const) expect(estimateMatchStart(input({ status }))).toBeNull();
  });
});

describe('averageMatchMinutes', () => {
  it('averages the most recent completed matches and ignores broken durations', () => {
    const at = (start: string, end: string) => ({ startedAt: `2026-12-05T${start}:00Z`, completedAt: `2026-12-05T${end}:00Z` });
    expect(averageMatchMinutes([at('09:00', '09:20'), at('09:00', '09:40'), { startedAt: null, completedAt: null }, at('09:00', '08:00')], 30)).toBe(30);
    expect(averageMatchMinutes([at('09:00', '09:10'), at('10:00', '10:30')], 30, 1)).toBe(30);
    expect(averageMatchMinutes([], 25)).toBe(25);
  });
});
