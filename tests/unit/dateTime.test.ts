import { describe, expect, it } from 'vitest';
import { formatMatchDateTime, formatMatchDay, formatMatchTime } from '@/utils/dateTime';

const now = new Date(2026, 10, 28, 9, 0);

describe('dateTime (rule R1)', () => {
  it('formats a time without seconds or a UTC marker', () => {
    expect(formatMatchTime(new Date(2026, 10, 28, 14, 36, 59))).toBe('2:36 PM');
  });

  it('formats a day as "weekday day month", adding the year only for another year', () => {
    expect(formatMatchDay(new Date(2026, 10, 28), 'en', now)).toBe('Sat 28 Nov');
    expect(formatMatchDay(new Date(2027, 0, 2), 'en', now)).toBe('Sat 2 Jan 2027');
  });

  it('joins day and time, and gives an empty string for missing or invalid input', () => {
    expect(formatMatchDateTime(new Date(2026, 10, 28, 14, 36), 'en', now)).toBe('Sat 28 Nov, 2:36 PM');
    expect(formatMatchDateTime(null)).toBe('');
    expect(formatMatchTime('not a date')).toBe('');
    expect(formatMatchDay(undefined)).toBe('');
  });
});
