// PATCH /orgs/{orgId}/members/{userId} (platform:admin or org:admin). Cannot demote the last org admin (409) and
// cannot change your own role (an org admin stepping down asks another admin, or leaves).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body, callerUserId, json, nowIso } from '../../handler-support';
import { errors } from '../../http/problem';
import { cacheKeys } from '../../middleware/membership-cache';
import { orgMemberToApi } from '../../serializers';
import { scopedAuditFor } from '../../views/audit';

export default defineHandler('updateOrgMember', async (ctx) => {
  const callerId = callerUserId(ctx);
  const { orgId, userId: targetId } = ctx.request.pathParams;
  const input = body<Schema<'OrgMemberUpdate'>>(ctx);
  const { memberships, orgs, users } = ctx.deps.repos;
  if (targetId === callerId) throw errors.forbidden('SELF_ROLE_CHANGE', 'You cannot change your own org role.');
  const current = await memberships.getOrgMember(orgId, targetId, { consistent: true });
  if (!current) throw errors.notFound('MEMBER_NOT_FOUND', 'This user is not a member of the org.');
  const displayName = (await users.getUsers([targetId])).get(targetId)?.displayName;
  if (current.role === input.role) return json(200, orgMemberToApi(current, { displayName }));

  const updated = await orgs.changeMemberRole(
    current,
    input.role,
    nowIso(ctx),
    scopedAuditFor(ctx, {
      actorId: callerId,
      action: 'org_member_update',
      entityType: 'org_member',
      entityId: targetId,
      description: `Changed ${displayName ?? targetId} from org ${current.role} to ${input.role}`,
      metadata: { orgId, from: current.role, to: input.role },
    }),
  );
  ctx.deps.membershipCache.invalidate(cacheKeys.orgMember(orgId, targetId));
  return json(200, orgMemberToApi(updated, { displayName }));
});
