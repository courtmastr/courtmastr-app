import { computed } from 'vue';
import { useMatchStore } from '@/stores/matches';
import { useRegistrationStore } from '@/stores/registrations';
import type { Match, Registration, Player } from '@/types';

export function useParticipantResolver() {
  const registrationStore = useRegistrationStore();

  const registrations = computed(() => registrationStore.registrations);
  const players = computed(() => registrationStore.players);

  // Names the API put on the loaded matches (registrationId -> display name). A volunteer PIN session may not list
  // registrations or players (SEC-08), so these are its only source of participant names.
  const matchStore = useMatchStore();
  const matchNames = computed(() => {
    const names = new Map<string, string>();
    const loaded: Match[] = matchStore.currentMatch ? [...matchStore.matches, matchStore.currentMatch] : matchStore.matches;
    for (const match of loaded) {
      if (match.participant1Id && match.participant1Name) names.set(match.participant1Id, match.participant1Name);
      if (match.participant2Id && match.participant2Name) names.set(match.participant2Id, match.participant2Name);
    }
    return names;
  });

  function getParticipantName(registrationId: string | undefined): string {
    if (!registrationId) return 'TBD';

    const registration = registrations.value.find((r: Registration) => r.id === registrationId);
    if (!registration) return matchNames.value.get(registrationId) ?? 'TBD';

    if (registration.teamName) {
      return registration.teamName;
    }

    const player = players.value.find((p: Player) => p.id === registration.playerId);
    if (player) {
      return `${player.firstName} ${player.lastName}`;
    }

    // Scorekeepers may list registrations but not players (#245): the match response carries the name.
    return matchNames.value.get(registrationId) ?? 'Unknown';
  }

  function getParticipantDisplay(registrationId: string | undefined): {
    name: string;
    isTeam: boolean;
    playerId: string | undefined;
  } {
    if (!registrationId) {
      return { name: 'TBD', isTeam: false, playerId: undefined };
    }

    const registration = registrations.value.find((r: Registration) => r.id === registrationId);
    if (!registration) {
      return { name: matchNames.value.get(registrationId) ?? 'TBD', isTeam: false, playerId: undefined };
    }

    if (registration.teamName) {
      return {
        name: registration.teamName,
        isTeam: true,
        playerId: registration.playerId,
      };
    }

    const player = players.value.find((p: Player) => p.id === registration.playerId);
    return {
      name: player ? `${player.firstName} ${player.lastName}` : matchNames.value.get(registrationId) ?? 'Unknown',
      isTeam: false,
      playerId: registration.playerId,
    };
  }

  /** A player's name by player id (a registration's player or partner), for messages that name one person. */
  function getPlayerName(playerId: string | undefined): string | undefined {
    const player = playerId ? players.value.find((p: Player) => p.id === playerId) : undefined;
    return player ? `${player.firstName} ${player.lastName}` : undefined;
  }

  interface MatchupParticipant {
    participant1Id?: string;
    participant2Id?: string;
    participant1Name?: string;
    participant2Name?: string;
  }

  function getMatchupString(match: MatchupParticipant): string {
    const p1 = match.participant1Name || getParticipantName(match.participant1Id);
    const p2 = match.participant2Name || getParticipantName(match.participant2Id);
    return `${p1} vs ${p2}`;
  }

  return {
    getParticipantName,
    getParticipantDisplay,
    getMatchupString,
    getPlayerName,
  };
}
