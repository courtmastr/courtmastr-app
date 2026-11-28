// GET /users (platform:admin): GSI2 USERS newest first. `q` filters the page by display-name or email prefix and
// `role` by platform role (admin = members of the Cognito admin group; any other value = everyone else).
// Each entry also carries the user's highest access and the orgs it comes from (T-31, T-32), read from the
// server-owned membership items: platform admin, then org admin, organizer, scorekeeper, check-in, player.
import type { Schema } from '@courtmastr/api-types';
import { PLATFORM_ADMIN_GROUP } from '../../auth/principal';
import { defineHandler } from '../../context';
import type { OrgMembership, TournamentMembership } from '../../data/repositories';
import { json, pageLimit, queryString } from '../../handler-support';
import { userToApi } from '../../serializers';

type AccessRole = Schema<'UserAccessRole'>;

export const highestAccessRole = (
  isPlatformAdmin: boolean,
  orgMemberships: readonly Pick<OrgMembership, 'role'>[],
  tournamentMemberships: readonly Pick<TournamentMembership, 'role'>[],
): AccessRole => {
  if (isPlatformAdmin) return 'platform_admin';
  if (orgMemberships.some((m) => m.role === 'admin')) return 'club_admin';
  if (orgMemberships.length > 0 || tournamentMemberships.some((m) => m.role === 'organizer')) return 'organizer';
  if (tournamentMemberships.some((m) => m.role === 'scorekeeper')) return 'scorekeeper';
  if (tournamentMemberships.some((m) => m.role === 'checkin')) return 'checkin';
  return 'player';
};

export default defineHandler('listUsers', async (ctx) => {
  const { users, memberships, tournaments } = ctx.deps.repos;
  const page = await users.listPage({ limit: pageLimit(ctx), cursor: queryString(ctx, 'cursor') });
  const [contacts, adminSubs, access] = await Promise.all([
    users.getContacts(page.items.map((u) => u.id)),
    ctx.deps.identity.listSubsInGroup(PLATFORM_ADMIN_GROUP).then((subs) => new Set(subs)),
    Promise.all(page.items.map(async (u) => ({ id: u.id, orgs: await memberships.orgsOfUser(u.id), tournaments: await memberships.tournamentsOfUser(u.id) }))),
  ]);
  // The org of each tournament a user volunteers in (one read per distinct tournament on the page).
  const tournamentOrg = new Map<string, Promise<string | null>>();
  const orgOfTournament = (tournamentId: string): Promise<string | null> => {
    let pending = tournamentOrg.get(tournamentId);
    if (!pending) {
      pending = tournaments.get(tournamentId).then((t) => t?.orgId ?? null);
      tournamentOrg.set(tournamentId, pending);
    }
    return pending;
  };
  const accessById = new Map(
    await Promise.all(
      access.map(async (a) => {
        const viaTournaments = await Promise.all(a.tournaments.map((t) => orgOfTournament(t.tournamentId)));
        const orgIds = [...new Set([...a.orgs.map((o) => o.orgId), ...viaTournaments.filter((o): o is string => o !== null)])];
        return [a.id, { orgIds, orgs: a.orgs, tournaments: a.tournaments }] as const;
      }),
    ),
  );
  const q = queryString(ctx, 'q')?.toLowerCase();
  const role = queryString(ctx, 'role');
  const items: Schema<'User'>[] = [];
  for (const user of page.items) {
    const isPlatformAdmin = user.cognitoSub !== undefined && adminSubs.has(user.cognitoSub);
    const view = userToApi({ user, contact: contacts.get(user.id) ?? null }, { isPlatformAdmin });
    if (q && !view.displayName.toLowerCase().startsWith(q) && !view.email.toLowerCase().startsWith(q)) continue;
    if (role && view.role !== role) continue;
    const a = accessById.get(user.id);
    items.push({ ...view, accessRole: highestAccessRole(isPlatformAdmin, a?.orgs ?? [], a?.tournaments ?? []), orgIds: a?.orgIds ?? [] });
  }
  const result: Schema<'UserPage'> = { items, nextCursor: page.nextCursor };
  return json(200, result);
});
