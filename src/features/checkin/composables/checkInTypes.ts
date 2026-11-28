import type { Registration } from '@/types';
import type { RegistrationId } from '@/types/advanced';

export type CheckInStatus = Extract<Registration['status'], 'approved' | 'checked_in' | 'no_show'>;

export interface CheckInSearchRow {
  id: RegistrationId | string;
  name: string;
  category: string;
  bibNumber?: number | null;
  partnerName?: string | null;
  status: CheckInStatus;
  // Individual player ID — set for doubles rows, undefined for singles
  playerId?: string;
  /** A doubles pair with one player here: "1 of 2 here" (item 26). */
  pairLabel?: string | null;
}

/** The players of a registration: one for singles, two for doubles. */
export const participantIdsOf = (registration: Registration): string[] =>
  [registration.playerId, registration.partnerPlayerId].filter((id): id is string => Boolean(id));

/** How many of the registration's players are marked present on the day. */
export const presentCountOn = (registration: Registration, dayKey: string): number => {
  const entry = registration.dailyCheckIns?.[dayKey];
  if (!entry) return 0;
  const players = participantIdsOf(registration);
  if (!entry.presence) return entry.checkedInAt ? players.length || 1 : 0;
  return players.filter((id) => entry.presence?.[id] === true).length;
};

/**
 * Every player of the registration is present on the day. The day's `checkedInAt` is stamped at the first
 * player's arrival, so it alone never means a doubles pair is complete (T-42).
 */
export const isFullyCheckedInOn = (registration: Registration, dayKey: string): boolean => {
  const entry = registration.dailyCheckIns?.[dayKey];
  if (!entry) return false;
  const players = participantIdsOf(registration);
  if (!entry.presence || players.length < 2) return Boolean(entry.checkedInAt) || presentCountOn(registration, dayKey) > 0;
  return players.every((id) => entry.presence?.[id] === true);
};

export const isCheckInSearchableStatus = (status: Registration['status']): status is CheckInStatus =>
  status === 'approved' || status === 'checked_in' || status === 'no_show';

export const toCheckInStatus = (status: Registration['status']): CheckInStatus | null =>
  isCheckInSearchableStatus(status) ? status : null;
