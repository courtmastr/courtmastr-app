// The Me read model: profile + linked player + server-owned memberships (AP30, AP3, AP17b).
import type { Schema } from '@courtmastr/api-types';
import type { UserPrincipal } from '../auth/principal';
import type { RequestContext } from '../context';
import { errors } from '../http/problem';
import { userToApi } from '../serializers';

export const loadMe = async (ctx: RequestContext, principal: UserPrincipal, userId: string): Promise<Schema<'Me'>> => {
  const { users, memberships, tournaments, orgs } = ctx.deps.repos;
  const [profile, playerId, tournamentMemberships, orgMemberships] = await Promise.all([
    users.getProfile(userId),
    users.linkedPlayerId(userId),
    memberships.tournamentsOfUser(userId),
    memberships.orgsOfUser(userId),
  ]);
  if (!profile) throw errors.notFound('PROFILE_NOT_CREATED', 'Create the profile with POST /me first.');
  const [tournamentRecords, orgRecords] = await Promise.all([
    tournaments.getMany(tournamentMemberships.map((m) => m.tournamentId)),
    orgs.getMany(orgMemberships.map((m) => m.orgId)),
  ]);
  const tournamentById = new Map(tournamentRecords.map((t) => [t.id, t]));
  return {
    user: userToApi(profile, principal),
    playerId,
    orgs: orgMemberships.map((m) => {
      const org = orgRecords.get(m.orgId);
      return { orgId: m.orgId, role: m.role, ...(org ? { orgName: org.name, slug: org.slug, ...(org.suspended ? { suspended: true } : {}) } : {}) };
    }),
    tournaments: tournamentMemberships.map((m) => {
      const t = tournamentById.get(m.tournamentId);
      return { tournamentId: m.tournamentId, role: m.role, ...(t ? { name: t.name, orgId: t.orgId } : {}) };
    }),
  };
};
