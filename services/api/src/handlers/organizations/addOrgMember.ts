// POST /orgs/{orgId}/members (platform:admin or org:admin). The org's adminCount moves in the same transaction;
// nobody adds themselves (no self-elevation). Audited in ORG#o#LOG.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body, callerUserId, json, nowIso, withIdempotency } from '../../handler-support';
import { errors } from '../../http/problem';
import { cacheKeys } from '../../middleware/membership-cache';
import { orgMemberToApi } from '../../serializers';
import { scopedAuditFor } from '../../views/audit';
import { resolveMemberTarget } from '../../views/members';

export default defineHandler('addOrgMember', async (ctx) => {
  const callerId = callerUserId(ctx);
  const orgId = ctx.request.pathParams.orgId;
  const input = body<Schema<'OrgMemberAdd'>>(ctx);
  if (!(await ctx.deps.repos.orgs.get(orgId))) throw errors.notFound('ORG_NOT_FOUND', 'Organization not found.');
  const target = await resolveMemberTarget(ctx, input);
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
