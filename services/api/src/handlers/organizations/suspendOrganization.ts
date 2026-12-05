// PUT /orgs/{orgId}/suspension (platform admin): sets the suspension (idempotent) with an org_suspend audit entry.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body, callerUserId, json } from '../../handler-support';
import { etag } from '../../middleware/conditional';
import { cleanText, orgAudit } from '../../workspace/common';
import { mutateOrg, orgToApi, requireOrgProfile } from '../../workspace/orgs';
import { cacheKeys } from '../../middleware/membership-cache';

export default defineHandler('suspendOrganization', async (ctx) => {
  const { orgId } = ctx.request.pathParams;
  const reason = cleanText(body<Schema<'OrgSuspension'>>(ctx).reason, 500);
  const current = await requireOrgProfile(ctx, orgId);
  if (current.suspended === true) return json(200, orgToApi(current), { etag: etag(current.ver) });
  const { response } = await mutateOrg(ctx, orgId, (org) => ({
    changes: { suspended: true, suspendedAt: ctx.now.toISOString(), suspendedBy: callerUserId(ctx), suspensionReason: reason },
    decorate: (tx) => tx.put(orgAudit(ctx, orgId, { action: 'org_suspend', entityType: 'org', entityId: orgId, description: `Suspended org ${org.name}`, metadata: { reason } })),
    respond: (next) => json(200, orgToApi(next), { etag: etag(next.ver) }),
  }));
  ctx.deps.membershipCache.invalidate(cacheKeys.orgSuspended(orgId));
  return response;
});
