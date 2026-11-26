// DELETE /orgs/{orgId}/members/{userId} (platform:admin, org:admin, or self to leave). The last org admin cannot be
// removed or leave (409).
import { defineHandler } from '../../context';
import { callerUserId } from '../../handler-support';
import { errors } from '../../http/problem';
import { cacheKeys } from '../../middleware/membership-cache';
import { scopedAuditFor } from '../../views/audit';

export default defineHandler('removeOrgMember', async (ctx) => {
  const callerId = callerUserId(ctx);
  const { orgId, userId: targetId } = ctx.request.pathParams;
  const current = await ctx.deps.repos.memberships.getOrgMember(orgId, targetId, { consistent: true });
  if (!current) throw errors.notFound('MEMBER_NOT_FOUND', 'This user is not a member of the org.');
  const leaving = targetId === callerId;
  await ctx.deps.repos.orgs.removeMember(
    current,
    scopedAuditFor(ctx, {
      actorId: callerId,
      action: leaving ? 'org_member_leave' : 'org_member_remove',
      entityType: 'org_member',
      entityId: targetId,
      description: leaving ? `Left the org (${current.role})` : `Removed org ${current.role} ${targetId}`,
      metadata: { orgId, role: current.role },
    }),
  );
  ctx.deps.membershipCache.invalidate(cacheKeys.orgMember(orgId, targetId));
  return { status: 204 };
});
