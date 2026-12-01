// Shared helpers for the match, scoring, court-queue and bracket stores (E8): which credential a request uses, and
// the If-Match version handshake. Not a store; plain functions over the API client.
import { useMatchStore } from '@/stores/matches';
import { useVolunteerAccessStore } from '@/stores/volunteerAccess';
import { isApiErrorWith, newIdempotencyKey, volunteerAuth, type Schema } from '@/services/api';
import type { Match } from '@/types';

/**
 * Thrown when a volunteer scorekeeper's session has expired or been invalidated by a PIN rotation. The scoring UI
 * catches this and prompts for PIN re-entry instead of silently failing.
 */
export class VolunteerSessionExpiredError extends Error {
  constructor() {
    super('Scorekeeper session expired. Please re-enter your PIN to continue scoring.');
    this.name = 'VolunteerSessionExpiredError';
  }
}

/**
 * Request headers for a tournament-scoped call: a volunteer (PIN) device sends its session token; everyone else
 * uses the signed-in user's JWT (added by the client). A volunteer device whose session lapsed must re-enter the PIN.
 */
export const authHeadersFor = (tournamentId: string): Record<string, string> => {
  const volunteerAccessStore = useVolunteerAccessStore();
  const token = volunteerAccessStore.tokenFor(tournamentId);
  if (token) return volunteerAuth(token);
  if (volunteerAccessStore.isVolunteerDevice && !volunteerAccessStore.currentSession) {
    throw new VolunteerSessionExpiredError();
  }
  return {};
};

/**
 * Thrown when a finalising command (complete, walkover, manual scores) was refused because the match changed
 * (412). It is never resubmitted: the scorer checks the current match first (spec 04). `current` is the refetched match.
 */
export class StaleMatchError extends Error {
  readonly current?: Match;
  constructor(current?: Match) {
    super('This match changed. Check the score.');
    this.name = 'StaleMatchError';
    this.current = current;
  }
}

/** The If-Match header value for a version. */
export const ifMatch = (version: number): string => `"${version}"`;

/** True when the server refused a write because the item changed since it was read (412). */
export const isStaleVersion = (error: unknown): boolean => isApiErrorWith(error, { status: 412 });

/** The typed params.header of an If-Match command plus the credential headers of the caller. */
export interface VersionedRequest {
  readonly header: { 'If-Match': string; 'Idempotency-Key': string };
  readonly headers: Record<string, string>;
}

/**
 * Runs an If-Match match command with the version the client holds (fetching the match first when it is not
 * loaded). A 412 refetches once and retries with the fresh version; the server re-validates the command.
 * The answer's match goes back into the match store.
 */
export const withMatchVersion = async <T>(
  tournamentId: string,
  matchId: string,
  run: (request: VersionedRequest) => Promise<T>,
  matchOf: (result: T) => Schema<'Match'> | undefined,
): Promise<T> => {
  const matchStore = useMatchStore();
  const auth = authHeadersFor(tournamentId);
  const versionOf = async (refresh: boolean): Promise<number> => {
    const held = refresh ? undefined : matchStore.serverMatch(matchId);
    if (held && typeof held.version === 'number') return held.version;
    // C-10: the re-read after a 412 goes past the service worker's cache (`fresh`), or it gets the same stale version.
    await matchStore.fetchMatch(tournamentId, matchId, undefined, undefined, refresh ? { fresh: true } : {});
    const fetched = matchStore.serverMatch(matchId);
    if (!fetched || typeof fetched.version !== 'number') throw new Error('Match not found');
    return fetched.version;
  };
  // A fresh Idempotency-Key per attempt: the retry after a 412 is a new request, not a replay of the refused one.
  const attempt = async (version: number): Promise<T> => run({ header: { 'If-Match': ifMatch(version), 'Idempotency-Key': newIdempotencyKey() }, headers: auth });
  let result: T;
  try {
    result = await attempt(await versionOf(false));
  } catch (err) {
    if (!isStaleVersion(err)) throw err;
    result = await attempt(await versionOf(true));
  }
  const match = matchOf(result);
  if (match) matchStore.applyServerMatch(match);
  return result;
};
