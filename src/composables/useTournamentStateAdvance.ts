import { computed, ref, type ComputedRef, type Ref } from 'vue';
import { useTournamentStore } from '@/stores/tournaments';
import { useNotificationStore } from '@/stores/notifications';
import { isApiError } from '@/services/api';
import {
    getNextTournamentState,
    getTournamentStateLabel,
    tournamentStateToStatus,
} from '@/guards/tournamentState';
import type { TournamentLifecycleState } from '@/types';

/**
 * Reusable composable for advancing / reverting tournament lifecycle state.
 * Keeps both `state` (lifecycle) and `status` (simple) in sync atomically.
 * The confirm dialog lives in StateBanner (StateChangeDialog); these actions run only after it is confirmed.
 *
 * Usage:
 *   const { advanceState, transitionTo, getNextState, transitioning } = useTournamentStateAdvance(tournamentId);
 */
export const useTournamentStateAdvance = (tournamentId: ComputedRef<string>): {
    advanceState: () => Promise<void>;
    transitionTo: (targetState: TournamentLifecycleState) => Promise<void>;
    getNextState: (currentState: TournamentLifecycleState | undefined) => TournamentLifecycleState | null;
    nextState: ComputedRef<TournamentLifecycleState | null>;
    transitioning: Ref<boolean>;
} => {
    const tournamentStore = useTournamentStore();
    const notificationStore = useNotificationStore();

    const tournament = computed(() => tournamentStore.currentTournament);
    const transitioning = ref(false);

    const getNextState = (currentState: TournamentLifecycleState | undefined): TournamentLifecycleState | null => {
        if (!currentState) return 'REG_OPEN';
        return getNextTournamentState(currentState);
    };

    const runTransition = async (targetState: TournamentLifecycleState): Promise<void> => {
        const fromState = tournament.value?.state;
        transitioning.value = true;
        try {
            await tournamentStore.updateTournament(tournamentId.value, {
                state: targetState,
                status: tournamentStateToStatus(targetState),
            });
            notificationStore.showToast(
                'success',
                fromState === 'COMPLETED' && targetState === 'LIVE'
                    ? 'Tournament reopened. It is Live again.'
                    : `Tournament is now ${getTournamentStateLabel(targetState)}.`,
            );
        } catch (error) {
            console.error('Error changing tournament state:', error);
            // API failures are already toasted by the store with the server's reason.
            if (!isApiError(error)) notificationStore.showToast('error', 'Could not change the tournament state.');
        } finally {
            transitioning.value = false;
        }
    };

    /** Advance to the next state in the lifecycle flow. */
    const advanceState = async (): Promise<void> => {
        if (!tournament.value?.state) return;
        const nextState = getNextTournamentState(tournament.value.state);
        if (!nextState) return;
        await runTransition(nextState);
    };

    /** Transition to a specific state (e.g. reopen COMPLETED -> LIVE). */
    const transitionTo = async (targetState: TournamentLifecycleState): Promise<void> => {
        await runTransition(targetState);
    };

    /**
     * Check what the next state would be without advancing.
     */
    const nextState = computed(() =>
        tournament.value?.state ? getNextTournamentState(tournament.value.state) : null
    );

    return {
        advanceState,
        transitionTo,
        getNextState,
        nextState,
        transitioning,
    };
};
