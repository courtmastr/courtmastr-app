// One rule for a registration's display name (issue 195, AUD-094): the team name when there is one, else the
// player's name, and for a doubles entry without a team name optionally both players ("A / B"). Callers pass how a
// player id becomes a name and what to show when nothing is known, so each screen keeps its own fallback.

interface NamedPlayer {
  readonly firstName: string;
  readonly lastName: string;
}

interface RegistrationNameSource {
  readonly teamName?: string | null;
  readonly playerId?: string | null;
  readonly partnerPlayerId?: string | null;
}

export interface RegistrationNameOptions {
  /** Shown when the registration or its player cannot be named. */
  readonly fallback: string;
  /** For a doubles entry without a team name, name both players ("A / B"). Default false: the first player only. */
  readonly pair?: boolean;
}

/** "First Last" for a player. */
export const playerFullName = (player: NamedPlayer): string => `${player.firstName} ${player.lastName}`;

/** The display name of a registration; `nameOfPlayer` resolves a player id (undefined when unknown). */
export const registrationName = (
  registration: RegistrationNameSource | undefined,
  nameOfPlayer: (playerId: string) => string | undefined,
  options: RegistrationNameOptions,
): string => {
  if (!registration) return options.fallback;
  if (registration.teamName) return registration.teamName;
  const main = registration.playerId ? nameOfPlayer(registration.playerId) : undefined;
  if (options.pair && registration.partnerPlayerId) {
    const partner = nameOfPlayer(registration.partnerPlayerId);
    return `${main ?? options.fallback} / ${partner ?? options.fallback}`;
  }
  return main ?? options.fallback;
};
