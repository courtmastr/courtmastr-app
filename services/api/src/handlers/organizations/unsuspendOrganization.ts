// DELETE /orgs/{orgId}/suspension (platform admin): lifts the suspension (idempotent) with an org_unsuspend entry.
import { defineHandler } from '../../context';
import { json } from '../../handler-support';
import { etag } from '../../middleware/conditional';
import { orgAudit } from '../../workspace/common';
import { mutateOrg, orgToApi, requireOrgProfile } from '../../workspace/orgs';
import { cacheKeys } from '../../middleware/membership-cache';

export default defineHandler('unsuspendOrganization', async (ctx) => {
  const { orgId } = ctx.request.pathParams;
  const current = await requireOrgProfile(ctx, orgId);
  if (current.suspended !== true) return json(200, orgToApi(current), { etag: etag(current.ver) });
  const { response } = await mutateOrg(ctx, orgId, (org) => ({
    changes: { suspended: false, suspendedAt: null, suspendedBy: null, suspensionReason: null },
    decorate: (tx) => tx.put(orgAudit(ctx, orgId, { action: 'org_unsuspend', entityType: 'org', entityId: orgId, description: `Lifted the suspension of org ${org.name}` })),
    respond: (next) => json(200, orgToApi(next), { etag: etag(next.ver) }),
  }));
  ctx.deps.membershipCache.invalidate(cacheKeys.orgSuspended(orgId));
  return response;
});
