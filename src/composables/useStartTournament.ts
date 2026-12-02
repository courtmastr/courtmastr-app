// QA-02: "Start Tournament" from the Event Center (the contextual nav button and Manage, Start Tournament). Starting is
// several lifecycle steps (close registration, seeding, draw, lock, live), each with its own confirmation and server
// checks. Both entry points open Match Control, where StateBanner walks those steps one at a time with
// StateChangeDialog: one code path to Live, and a failed step keeps the last good state and shows the server's reason.
import { useRouter } from 'vue-router';

export interface StartTournament {
  /** Opens Match Control on the next lifecycle step. */
  startTournament: (tournamentId: string) => Promise<void>;
}

export const useStartTournament = (): StartTournament => {
  const router = useRouter();
  const startTournament = async (tournamentId: string): Promise<void> => {
    if (!tournamentId) return;
    await router.push({ path: `/tournaments/${tournamentId}/match-control` });
  };
  return { startTournament };
};
