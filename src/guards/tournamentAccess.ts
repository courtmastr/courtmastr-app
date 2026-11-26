// Route access from server-owned memberships (GET /me), never from a client-held role (E8, SEC-01).
import { api, call } from '@/services/api';
import { useAuthStore } from '@/stores/auth';

export type StaffAccessLevel = 'manage' | 'score' | 'checkin';

const orgIdByTournament = new Map<string, string | null>();

/** Tests and sign-out: forget cached tournament -> org lookups. */
export const clearTournamentOrgCache = (): void => {
  orgIdByTournament.clear();
};

/**
 * The tournament's org, from the membership summary when /me has it, otherwise one GET /tournaments/{id}.
 * A 403/404 means the user cannot read the tournament at all, which answers the access question too (null).
 */
export const resolveTournamentOrgId = async (tournamentId: string): Promise<string | null> => {
  const authStore = useAuthStore();
  const fromMembership = authStore.tournamentMemberships.find((t) => t.tournamentId === tournamentId)?.orgId;
  if (fromMembership) return fromMembership;
  if (orgIdByTournament.has(tournamentId)) return orgIdByTournament.get(tournamentId) ?? null;
  try {
    const tournament = await call(api.GET('/tournaments/{tournamentId}', { params: { path: { tournamentId } } }), {
      toast: false,
      quietStatuses: [401, 403, 404],
    });
    orgIdByTournament.set(tournamentId, tournament.orgId);
    return tournament.orgId;
  } catch {
    orgIdByTournament.set(tournamentId, null);
    return null;
  }
};

const allowed = (level: StaffAccessLevel, tournamentId: string, orgId: string | null): boolean => {
  const authStore = useAuthStore();
  if (level === 'manage') return authStore.canManageTournament(tournamentId, orgId);
  if (level === 'score') return authStore.canScoreTournament(tournamentId, orgId);
  return authStore.canCheckInTournament(tournamentId, orgId);
};

/**
 * Whether the signed-in user holds `level` on the tournament: platform admin, a tournament membership with that
 * role (organizer implies scorekeeper and check-in), or org admin of the tournament's org.
 */
export const hasTournamentAccess = async (tournamentId: string, level: StaffAccessLevel): Promise<boolean> => {
  if (allowed(level, tournamentId, null)) return true;
  const authStore = useAuthStore();
  // Only an org admin can gain access through the tournament's org; skip the lookup for everyone else.
  if (!authStore.orgMemberships.some((o) => o.role === 'admin')) return false;
  const orgId = await resolveTournamentOrgId(tournamentId);
  return orgId !== null && allowed(level, tournamentId, orgId);
};
