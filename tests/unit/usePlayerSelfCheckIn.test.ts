import { describe, expect, it } from 'vitest';
import {
  checkInableEntries,
  playerCheckInState,
  type MyCheckIn,
  type MyCheckInEntry,
} from '@/features/checkin/composables/usePlayerSelfCheckIn';

const entry = (overrides: Partial<MyCheckInEntry> = {}): MyCheckInEntry => ({
  registrationId: 'r1',
  categoryId: 'c1',
  categoryName: "Men's Singles",
  partnerName: null,
  status: 'approved',
  checkInOpen: true,
  checkedIn: false,
  checkedInAt: null,
  bibNumber: null,
  ...overrides,
});

const data = (entries: MyCheckInEntry[], selfCheckInEnabled = true): MyCheckIn => ({
  tournament: { id: 't1', name: 'Spring Open', slug: 'spring-open', status: 'active' },
  selfCheckInEnabled,
  dateKey: '2026-11-28',
  entries,
});

describe('playerCheckInState (item 15)', () => {
  it('is loading before data and unavailable after a failure', () => {
    expect(playerCheckInState(null, false)).toBe('loading');
    expect(playerCheckInState(null, true)).toBe('unavailable');
  });

  it('is noEntry when the player has no live entry', () => {
    expect(playerCheckInState(data([]), false)).toBe('noEntry');
    expect(playerCheckInState(data([entry({ status: 'withdrawn' })]), false)).toBe('noEntry');
  });

  it('is disabled when the organizer turned self check-in off', () => {
    expect(playerCheckInState(data([entry()], false), false)).toBe('disabled');
  });

  it('is notOpen when no entry has check-in open', () => {
    expect(playerCheckInState(data([entry({ checkInOpen: false })]), false)).toBe('notOpen');
  });

  it('is ready while an open entry is not checked in, and done once every entry is', () => {
    expect(playerCheckInState(data([entry()]), false)).toBe('ready');
    expect(playerCheckInState(data([entry({ checkedIn: true })]), false)).toBe('done');
  });

  it('checks in only open, approved entries not yet checked in', () => {
    const list = checkInableEntries(data([
      entry({ registrationId: 'a' }),
      entry({ registrationId: 'b', checkedIn: true }),
      entry({ registrationId: 'c', checkInOpen: false }),
      entry({ registrationId: 'd', status: 'pending' }),
    ]));
    expect(list.map((e) => e.registrationId)).toEqual(['a']);
  });
});
