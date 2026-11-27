// Alert types a player can mute in Me (NotificationTypeSettings in the API). The server owns the stored choice.
import type { AlertType, NotificationPreferences } from '../services/mobileEndpoints';

export interface AlertDescriptor {
  readonly type: AlertType;
  readonly label: string;
  readonly when: string;
}

export const ALERTS: readonly AlertDescriptor[] = [
  { type: 'match_ready', label: 'Court ready', when: 'Your match is assigned to a court' },
  { type: 'match_next_up', label: 'Next up', when: 'One match ahead of yours on the queue' },
  { type: 'check_in_open', label: 'Check-in open', when: 'The check-in window opens for your event' },
  { type: 'schedule_change', label: 'Schedule change', when: 'Your planned time or court moves' },
  { type: 'match_completed', label: 'Result posted', when: 'Your match result is final' },
  { type: 'registration_approved', label: 'Registration approved', when: 'The organizer accepts your entry' },
  { type: 'announcement', label: 'Announcements', when: 'Messages from the organizer' },
];

export const DEFAULT_PREFERENCES: NotificationPreferences = {
  push: true,
  types: {
    match_ready: true,
    match_next_up: true,
    match_completed: true,
    schedule_change: true,
    check_in_open: true,
    registration_approved: true,
    announcement: true,
  },
};

/** A push payload's target screen. Every push opens the exact match card, not the home tab. */
export const routeForPush = (data: Record<string, unknown> | undefined): string => {
  const tournamentId = typeof data?.tournamentId === 'string' ? data.tournamentId : null;
  const matchId = typeof data?.matchId === 'string' ? data.matchId : null;
  if (tournamentId && matchId) return `/tabs/matches/${encodeURIComponent(tournamentId)}/${encodeURIComponent(matchId)}`;
  return '/tabs/today';
};
