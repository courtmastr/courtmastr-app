import type { Schema } from '@courtmastr/api-types';
import { PLATFORM_ADMIN_GROUP } from '../../auth/principal';
import { defineHandler } from '../../context';
import { json, pageLimit, queryString } from '../../handler-support';
import { errors } from '../../http/problem';
import { orgMemberToApi } from '../../serializers';
import { listLiveOrgInvites, orgInviteToApi } from '../../workspace/org-invites';

export default defineHandler('listOrgMembers', async (ctx) => {
  const orgId = ctx.request.pathParams.orgId;
  const { orgs, memberships, users } = ctx.deps.repos;
  const [org, page] = await Promise.all([orgs.get(orgId), memberships.listOrgMembers(orgId, { limit: pageLimit(ctx), cursor: queryString(ctx, 'cursor') })]);
  if (!org) throw errors.notFound('ORG_NOT_FOUND', 'Organization not found.');
  const userIds = page.items.map((m) => m.userId);
  // Emails are contact data: org admins and platform admins only, never an org organizer (T-34).
  const showEmail = ctx.authz.grantedBy === 'org:admin' || ctx.authz.grantedBy === 'platform:admin';
  // Pending invites carry an email, so the same audience; first page only (spec 06 4.1).
  const withInvites = showEmail && !queryString(ctx, 'cursor');
  const [profiles, contacts, adminSubs, invites] = await Promise.all([
    users.getUsers(userIds),
    showEmail ? users.getContacts(userIds) : Promise.resolve(null),
    ctx.deps.identity
      .listSubsInGroup(PLATFORM_ADMIN_GROUP)
      .then((subs) => new Set(subs))
      .catch((err: unknown) => {
        ctx.logger.warn('Platform admin group unavailable; members listed without the flag', { error: String(err) });
        return null;
      }),
    withInvites ? listLiveOrgInvites(ctx, orgId) : Promise.resolve(null),
  ]);
  const result: Schema<'OrganizationMemberPage'> = {
    items: page.items.map((m) => {
      const sub = profiles.get(m.userId)?.cognitoSub;
      return orgMemberToApi(m, {
        displayName: profiles.get(m.userId)?.displayName,
        email: contacts?.get(m.userId)?.email,
        isPlatformAdmin: adminSubs ? sub !== undefined && adminSubs.has(sub) : undefined,
      });
    }),
    nextCursor: page.nextCursor,
    ...(invites ? { pendingInvites: invites.map(orgInviteToApi) } : {}),
  };
  return json(200, result);
});
