// One label per state everywhere in the UI (#252). Lifecycle states have their own labels in
// src/guards/tournamentState.ts; the coarse tournament status below uses the same words ("Live", not "Active").
import { TOURNAMENT_STATUS_LABELS } from '@/types';
import type { CourtStatus, MatchStatus, RegistrationStatus, TournamentStatus } from '@/types';

export const TOURNAMENT_STATUS_LABEL: Record<TournamentStatus, string> = TOURNAMENT_STATUS_LABELS;

export const MATCH_STATUS_LABEL: Record<MatchStatus, string> = {
  scheduled: 'Scheduled',
  ready: 'Ready',
  in_progress: 'In progress',
  completed: 'Completed',
  walkover: 'Walkover',
  cancelled: 'Cancelled',
};

export const COURT_STATUS_LABEL: Record<CourtStatus, string> = {
  available: 'Available',
  in_use: 'In use',
  maintenance: 'Maintenance',
};

export const REGISTRATION_STATUS_LABEL: Record<RegistrationStatus, string> = {
  pending: 'Pending',
  approved: 'Approved',
  rejected: 'Rejected',
  withdrawn: 'Withdrawn',
  checked_in: 'Checked in',
  no_show: 'No show',
};

/** A readable fallback for a value the maps do not know yet: "in_use" becomes "In use". */
const humanize = (value: string): string => {
  const words = value.replace(/_/g, ' ').trim().toLowerCase();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : '';
};

const label = <K extends string>(map: Record<K, string>, value: string | null | undefined): string =>
  value ? (map as Record<string, string>)[value] ?? humanize(value) : '';

export const tournamentStatusLabel = (status: string | null | undefined): string => label(TOURNAMENT_STATUS_LABEL, status);
export const matchStatusLabel = (status: string | null | undefined): string => label(MATCH_STATUS_LABEL, status);
export const courtStatusLabel = (status: string | null | undefined): string => label(COURT_STATUS_LABEL, status);
export const registrationStatusLabel = (status: string | null | undefined): string => label(REGISTRATION_STATUS_LABEL, status);
