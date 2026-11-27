// Alert types a player can mute in Me. "Court ready" is on by default; the server owns the stored choice.
import type { AlertType, NotificationPreferences } from '../services/mobileEndpoints';

export interface AlertDescriptor {
  readonly type: AlertType;
  readonly label: string;
  readonly when: string;
}

export const ALERTS: readonly AlertDescriptor[] = [
  { type: 'court_ready', label: 'Court ready', when: 'Your match is assigned to a court' },
  { type: 'next_up', label: 'Next up', when: 'One match ahead of yours on the queue' },
  { type: 'check_in_open', label: 'Check-in open', when: 'The check-in window opens for your event' },
  { type: 'schedule_change', label: 'Schedule change', when: 'Your planned time or court moves' },
  { type: 'missed_call', label: 'Missed call', when: 'No check-in at the court 5 min after the call' },
  { type: 'result_posted', label: 'Result posted', when: 'Your match result is final (in the app only)' },
];

export const DEFAULT_PREFERENCES: NotificationPreferences = {
  court_ready: true,
  next_up: true,
  check_in_open: true,
  schedule_change: true,
  missed_call: true,
  result_posted: true,
};

/** A push payload's target screen. Every push opens the exact match card, not the home tab. */
export const routeForPush = (data: Record<string, unknown> | undefined): string => {
  const tournamentId = typeof data?.tournamentId === 'string' ? data.tournamentId : null;
  const matchId = typeof data?.matchId === 'string' ? data.matchId : null;
  if (tournamentId && matchId) return `/tabs/matches/${encodeURIComponent(tournamentId)}/${encodeURIComponent(matchId)}`;
  return '/tabs/today';
};
