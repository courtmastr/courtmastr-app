import { describe, expect, it } from 'vitest';
import { nameById } from '@/utils/lookups';
import { formatShortDate, toDate } from '@/utils/dateTime';

describe('nameById (issue 199)', () => {
  const items = [{ id: 'a', name: 'Men Singles' }, { id: 'b', name: '' }];

  it('returns the name for a known id', () => {
    expect(nameById(items, 'a', 'Unknown')).toBe('Men Singles');
  });

  it('falls back for empty, unknown or blank-name ids', () => {
    expect(nameById(items, undefined, 'Unknown')).toBe('Unknown');
    expect(nameById(items, 'zz', 'Event')).toBe('Event');
    expect(nameById(items, 'b', 'Match')).toBe('Match');
  });
});

describe('shared date helpers (issue 199)', () => {
  it('toDate accepts Date, ISO and epoch, rejects junk', () => {
    const d = new Date(2026, 10, 28, 14, 36);
    expect(toDate(d)).toBe(d);
    expect(toDate(d.toISOString())?.getTime()).toBe(d.getTime());
    expect(toDate(d.getTime())?.getTime()).toBe(d.getTime());
    expect(toDate('not a date')).toBeNull();
    expect(toDate(undefined)).toBeNull();
  });

  it('formatShortDate prints "Nov 28, 2026" or the empty text', () => {
    expect(formatShortDate(new Date(2026, 10, 28))).toBe('Nov 28, 2026');
    expect(formatShortDate(undefined, 'Never')).toBe('Never');
  });
});
