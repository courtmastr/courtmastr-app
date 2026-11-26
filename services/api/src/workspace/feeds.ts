// Feed serializers (E5): activity entries (server-written only, SEC-12) and audit entries. Item kinds that the
// public ActivityType enum does not name are mapped onto the closest member.
import type { Schema } from '@courtmastr/api-types';
import type { Item } from '../data/table';

const ACTIVITY_TYPES = new Set<string>([
  'match_completed',
  'match_started',
  'match_ready',
  'court_assigned',
  'court_maintenance',
  'court_available',
  'match_reassigned',
  'bracket_generated',
  'tournament_started',
  'announcement',
]);

const KIND_ALIASES: Record<string, Schema<'ActivityType'>> = { match_walkover: 'match_completed' };

export const activityTypeOf = (kind: unknown): Schema<'ActivityType'> => {
  const value = String(kind ?? '');
  if (ACTIVITY_TYPES.has(value)) return value as Schema<'ActivityType'>;
  return KIND_ALIASES[value] ?? 'announcement';
};

export const activityToApi = (item: Item): Schema<'TournamentActivity'> => {
  const details = item.details as Schema<'TournamentActivity'>['details'] | undefined;
  return {
    id: String(item.id),
    tournamentId: String(item.tournamentId),
    type: activityTypeOf(item.kind),
    message: String(item.message ?? ''),
    ...(details ? { details } : item.entityId && String(item.kind).startsWith('match_') ? { details: { matchId: String(item.entityId) } } : {}),
    createdAt: String(item.createdAt),
  };
};
