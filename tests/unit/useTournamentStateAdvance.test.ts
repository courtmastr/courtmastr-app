import { computed } from 'vue';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useTournamentStateAdvance } from '@/composables/useTournamentStateAdvance';
import { ApiError } from '@/services/api';

const mockStores = vi.hoisted(() => ({
  tournamentStore: {
    currentTournament: null as { state?: string } | null,
    updateTournament: vi.fn(),
  },
  notificationStore: {
    showToast: vi.fn(),
  },
}));

vi.mock('@/stores/tournaments', () => ({
  useTournamentStore: () => mockStores.tournamentStore,
}));

vi.mock('@/stores/notifications', () => ({
  useNotificationStore: () => mockStores.notificationStore,
}));

describe('useTournamentStateAdvance', () => {
  beforeEach(() => {
    mockStores.tournamentStore.currentTournament = { state: 'REG_OPEN' };
    mockStores.tournamentStore.updateTournament.mockReset().mockResolvedValue(undefined);
    mockStores.notificationStore.showToast.mockReset();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  it('computes next state and supports default first transition when state is missing', () => {
    const tournamentId = computed(() => 't1');
    const { getNextState, nextState } = useTournamentStateAdvance(tournamentId);

    expect(getNextState(undefined)).toBe('REG_OPEN');
    expect(nextState.value).toBe('REG_CLOSED');
  });

  it('advances state and keeps status synchronized', async () => {
    mockStores.tournamentStore.currentTournament = { state: 'BRACKET_GENERATED' };
    const tournamentId = computed(() => 't1');
    const { advanceState, transitioning } = useTournamentStateAdvance(tournamentId);

    const pending = advanceState();
    expect(transitioning.value).toBe(true);
    await pending;

    expect(transitioning.value).toBe(false);
    expect(mockStores.tournamentStore.updateTournament).toHaveBeenCalledWith('t1', {
      state: 'BRACKET_LOCKED',
      status: 'active',
    });
    expect(mockStores.notificationStore.showToast).toHaveBeenCalledWith(
      'success',
      'Tournament is now Bracket Locked.'
    );
  });

  it('does nothing when no current state exists', async () => {
    mockStores.tournamentStore.currentTournament = {};
    const tournamentId = computed(() => 't1');
    const { advanceState } = useTournamentStateAdvance(tournamentId);

    await advanceState();

    expect(mockStores.tournamentStore.updateTournament).not.toHaveBeenCalled();
    expect(mockStores.notificationStore.showToast).not.toHaveBeenCalled();
  });

  it('shows an error toast when a non-API failure stops the transition', async () => {
    mockStores.tournamentStore.updateTournament.mockRejectedValueOnce(new Error('update failed'));
    const tournamentId = computed(() => 't1');
    const { advanceState, transitioning } = useTournamentStateAdvance(tournamentId);

    await advanceState();

    expect(transitioning.value).toBe(false);
    expect(mockStores.notificationStore.showToast).toHaveBeenCalledWith(
      'error',
      'Could not change the tournament state.'
    );
  });

  it('does not toast twice for an API failure (the store already showed the server reason)', async () => {
    mockStores.tournamentStore.updateTournament.mockRejectedValueOnce(new ApiError(409, null));
    const tournamentId = computed(() => 't1');
    const { advanceState } = useTournamentStateAdvance(tournamentId);

    await advanceState();

    expect(mockStores.notificationStore.showToast).not.toHaveBeenCalled();
  });

  it('reopens a completed tournament with its own toast', async () => {
    mockStores.tournamentStore.currentTournament = { state: 'COMPLETED' };
    const tournamentId = computed(() => 't1');
    const { transitionTo } = useTournamentStateAdvance(tournamentId);

    await transitionTo('LIVE');

    expect(mockStores.tournamentStore.updateTournament).toHaveBeenCalledWith('t1', {
      state: 'LIVE',
      status: 'active',
    });
    expect(mockStores.notificationStore.showToast).toHaveBeenCalledWith(
      'success',
      'Tournament reopened. It is Live again.'
    );
  });

  it('transitions directly to a target state', async () => {
    mockStores.tournamentStore.currentTournament = { state: 'LIVE' };
    const tournamentId = computed(() => 't1');
    const { transitionTo } = useTournamentStateAdvance(tournamentId);

    await transitionTo('COMPLETED');

    expect(mockStores.notificationStore.showToast).toHaveBeenCalledWith(
      'success',
      'Tournament is now Completed.'
    );
  });
});
