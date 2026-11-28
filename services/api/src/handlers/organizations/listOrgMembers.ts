import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { json, pageLimit, queryString } from '../../handler-support';
import { errors } from '../../http/problem';
import { orgMemberToApi } from '../../serializers';

export default defineHandler('listOrgMembers', async (ctx) => {
  const orgId = ctx.request.pathParams.orgId;
  const { orgs, memberships, users } = ctx.deps.repos;
  const [org, page] = await Promise.all([orgs.get(orgId), memberships.listOrgMembers(orgId, { limit: pageLimit(ctx), cursor: queryString(ctx, 'cursor') })]);
  if (!org) throw errors.notFound('ORG_NOT_FOUND', 'Organization not found.');
  const profiles = await users.getUsers(page.items.map((m) => m.userId));
  const result: Schema<'OrganizationMemberPage'> = {
    items: page.items.map((m) => orgMemberToApi(m, profiles.get(m.userId)?.displayName)),
    nextCursor: page.nextCursor,
  };
  return json(200, result);
});
