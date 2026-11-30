import { beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useScheduleConflictMessage } from '@/composables/useScheduleConflictMessage';
import { ApiError } from '@/services/api';
import { useMatchStore } from '@/stores/matches';
import { useRegistrationStore } from '@/stores/registrations';
import type { Match, Player } from '@/types';

const other: Match = {
  id: 'm-other',
  tournamentId: 't1',
  categoryId: 'cat-1',
  round: 2,
  matchNumber: 3,
  bracketPosition: { bracket: 'winners', round: 2, position: 3 },
  participant1Id: 'reg-1',
  participant2Id: 'reg-2',
  participant1Name: 'Asha Rao',
  participant2Name: 'Ben Ito',
  status: 'scheduled',
  scores: [],
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
};

const conflict = (conflicts: Array<Record<string, string>>): ApiError =>
  new ApiError(409, { type: 'about:blank', status: 409, title: 'Conflict', code: 'SCHEDULE_CONFLICT', detail: 'Player p-asha is in match m-other at the same time.', ...{ conflicts } });

// One readable message for a refused move (SCHEDULE_CONFLICT): the other match by its label, the player by name.
describe('useScheduleConflictMessage', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    useMatchStore().matches = [other];
    useRegistrationStore().players = [{ id: 'p-asha', firstName: 'Asha', lastName: 'Rao' } as Player];
  });

  it('names the player and the other match', () => {
    const { scheduleErrorMessage } = useScheduleConflictMessage();
    expect(scheduleErrorMessage(conflict([{ matchId: 'm-other', reason: 'PLAYER_OVERLAP', playerId: 'p-asha' }]), 'Failed to move the match')).toBe(
      'Cannot move the match: Asha Rao is already playing Round 2 - Match #3: Asha Rao vs Ben Ito at that time.',
    );
    expect(scheduleErrorMessage(conflict([{ matchId: 'm-other', reason: 'REST_TIME', playerId: 'p-asha' }]), 'Failed to move the match')).toBe(
      'Cannot move the match: Asha Rao would not get the minimum rest around Round 2 - Match #3: Asha Rao vs Ben Ito.',
    );
    expect(scheduleErrorMessage(conflict([{ matchId: 'm-other', reason: 'COURT_CAPACITY' }]), 'Failed to move the match')).toBe(
      'Cannot move the match: More matches would be planned at once than there are courts.',
    );
  });

  it('offers an override only when every conflict is rest time or court capacity', () => {
    const { overridableConflictMessage } = useScheduleConflictMessage();
    expect(overridableConflictMessage(conflict([{ matchId: 'm-other', reason: 'REST_TIME', playerId: 'p-asha' }, { matchId: 'm-other', reason: 'COURT_CAPACITY' }]))).toBe(
      'This move breaks the schedule rules: Asha Rao would not get the minimum rest around Round 2 - Match #3: Asha Rao vs Ben Ito. More matches would be planned at once than there are courts.',
    );
    expect(overridableConflictMessage(conflict([{ matchId: 'm-other', reason: 'REST_TIME', playerId: 'p-asha' }, { matchId: 'm-other', reason: 'PLAYER_OVERLAP', playerId: 'p-asha' }]))).toBeNull();
    expect(overridableConflictMessage(new Error('boom'))).toBeNull();
  });

  it('falls back to the caller\'s text and the server reason for any other failure', () => {
    const { scheduleErrorMessage } = useScheduleConflictMessage();
    const changed = new ApiError(409, { type: 'about:blank', status: 409, title: 'Conflict', code: 'MATCH_IN_PROGRESS', detail: 'An in-progress match cannot be rescheduled.' });
    expect(scheduleErrorMessage(changed, 'Failed to move the match')).toBe('Failed to move the match: An in-progress match cannot be rescheduled.');
    expect(scheduleErrorMessage(new Error('boom'), 'Failed to move the match')).toBe('Failed to move the match');
  });
});
