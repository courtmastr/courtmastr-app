import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CHECKIN_TIMEZONE,
  computeCheckIn,
  computeResetTargets,
  formatCheckInDateKey,
  formatDateKey,
  getTodayKey,
  getTodayWindowUTC,
} from '../src';

describe('formatCheckInDateKey', () => {
  it('defaults to America/Chicago, matching the backend day boundary', () => {
    expect(DEFAULT_CHECKIN_TIMEZONE).toBe('America/Chicago');
    // 00:30Z on Apr 15 is still Apr 14 in Chicago (CDT, UTC-5)
    expect(formatCheckInDateKey(new Date('2026-04-15T00:30:00.000Z'))).toBe('2026-04-14');
    expect(formatCheckInDateKey(new Date('2026-04-15T06:00:00.000Z'))).toBe('2026-04-15');
  });

  it('takes the timezone as a parameter', () => {
    const date = new Date('2026-04-15T00:30:00.000Z');
    expect(formatCheckInDateKey(date, 'UTC')).toBe('2026-04-15');
    expect(formatCheckInDateKey(date, 'Asia/Kolkata')).toBe('2026-04-15');
    expect(formatCheckInDateKey(date, 'America/Los_Angeles')).toBe('2026-04-14');
  });

  it('agrees with formatDateKey and getTodayKey', () => {
    const now = new Date('2026-11-26T05:59:59.000Z');
    expect(formatDateKey(now, 'America/Chicago')).toBe(formatCheckInDateKey(now));
    expect(getTodayKey('America/Chicago', now)).toBe('2026-11-25');
    expect(getTodayKey(undefined, now)).toBe('2026-11-25');
  });
});

describe('getTodayWindowUTC / computeResetTargets', () => {
  it('returns the 24h local-day window in UTC', () => {
    const { windowStart, windowEnd } = getTodayWindowUTC(new Date('2026-04-15T06:00:00.000Z'), 'America/Chicago');
    expect(windowStart.toISOString()).toBe('2026-04-15T05:00:00.000Z');
    expect(windowEnd.toISOString()).toBe('2026-04-16T05:00:00.000Z');
  });

  it('resets only checked_in / no_show registrations with a match in the window', () => {
    const windowStart = new Date('2026-04-15T05:00:00.000Z');
    const windowEnd = new Date('2026-04-16T05:00:00.000Z');
    const ids = computeResetTargets({
      matches: [
        { participant1Id: 'r1', participant2Id: 'r2', plannedStartAt: new Date('2026-04-15T15:00:00.000Z') },
        { participant1Id: 'r3', participant2Id: 'r4', plannedStartAt: new Date('2026-04-16T15:00:00.000Z') },
        { participant1Id: 'r5', plannedStartAt: null },
      ],
      registrationStatuses: new Map([
        ['r1', 'checked_in'],
        ['r2', 'approved'],
        ['r3', 'checked_in'],
        ['r5', 'no_show'],
      ]),
      windowStart,
      windowEnd,
    });
    expect(ids).toEqual(['r1']);
  });
});

describe('computeCheckIn', () => {
  it('marks a doubles team checked in only when both players are present', () => {
    const first = computeCheckIn({
      participantIds: ['p1'],
      requiredParticipantIds: ['p1', 'p2'],
      currentPresence: {},
      hasCheckedInAt: false,
    });
    expect(first).toEqual({ nextPresence: { p1: true }, allPresent: false, nextStatus: 'approved', setCheckedInAt: false });

    const second = computeCheckIn({
      participantIds: ['p2'],
      requiredParticipantIds: ['p1', 'p2'],
      currentPresence: first.nextPresence,
      hasCheckedInAt: false,
    });
    expect(second).toEqual({ nextPresence: { p1: true, p2: true }, allPresent: true, nextStatus: 'checked_in', setCheckedInAt: true });
  });

  it('never reports allPresent with no required participants', () => {
    expect(computeCheckIn({ participantIds: ['x'], requiredParticipantIds: [], currentPresence: {}, hasCheckedInAt: false }).allPresent).toBe(false);
  });
});
