// POST /orgs/{orgId}/members (platform:admin or org:admin). The org's adminCount moves in the same transaction;
// nobody adds themselves (no self-elevation). Audited in ORG#o#LOG. An email nobody has signed up with becomes a
// pending invite (202, spec 06 4.1); only USER_NOT_FOUND does that, EMAIL_AMBIGUOUS stays 409.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body, callerUserId, json, nowIso, withIdempotency } from '../../handler-support';
import { ApiError, errors } from '../../http/problem';
import { cacheKeys } from '../../middleware/membership-cache';
import { orgMemberToApi } from '../../serializers';
import { scopedAuditFor } from '../../views/audit';
import { resolveMemberTarget } from '../../views/members';
import { createOrgInvite, orgInviteToApi } from '../../workspace/org-invites';

export default defineHandler('addOrgMember', async (ctx) => {
  const callerId = callerUserId(ctx);
  const orgId = ctx.request.pathParams.orgId;
  const input = body<Schema<'OrgMemberAdd'>>(ctx);
  if (!(await ctx.deps.repos.orgs.get(orgId))) throw errors.notFound('ORG_NOT_FOUND', 'Organization not found.');
  let target;
  try {
    target = await resolveMemberTarget(ctx, input);
  } catch (err) {
    if (!(input.email && !input.userId && err instanceof ApiError && err.code === 'USER_NOT_FOUND')) throw err;
    const invite = await createOrgInvite(ctx, { orgId, email: input.email, role: input.role, callerId });
    return json(202, orgInviteToApi(invite));
  }
  if (target.id === callerId) throw errors.forbidden('SELF_ELEVATION', 'You cannot add yourself or change your own role.');

  const now = nowIso(ctx);
  const audit = scopedAuditFor(ctx, {
    actorId: callerId,
    action: 'org_member_add',
    entityType: 'org_member',
    entityId: target.id,
    description: `Added ${target.displayName} as org ${input.role}`,
    metadata: { orgId, role: input.role },
  });
  const preview = { orgId, userId: target.id, role: input.role, joinedAt: now, addedBy: callerId };
  const response = json(201, orgMemberToApi(preview, { displayName: target.displayName }));
  await ctx.deps.repos.orgs.addMember({ orgId, userId: target.id, role: input.role, addedBy: callerId, now }, audit, withIdempotency(ctx, response));
  ctx.deps.membershipCache.invalidate(cacheKeys.orgMember(orgId, target.id));
  return response;
});
