// PUT /orgs/{orgId}/entitlements (platform admins only, spec 01): sets the org's paid features with an audit entry.
// The projector rebuilds every tournament of the org when they change, so public pages learn the new liveScores.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body, json } from '../../handler-support';
import { orgEntitlementsToApi } from '../../realtime/entitlements';
import { orgAudit } from '../../workspace/common';
import { mutateOrg } from '../../workspace/orgs';

export default defineHandler('setOrgEntitlements', async (ctx) => {
  const { orgId } = ctx.request.pathParams;
  const input = body<Schema<'OrgEntitlementsUpdate'>>(ctx);
  const { response } = await mutateOrg(ctx, orgId, (org) => {
    const entitlements = { ...orgEntitlementsToApi(org), ...input };
    return {
      changes: { entitlements },
      decorate: (tx) =>
        tx.put(orgAudit(ctx, orgId, { action: 'org_entitlements_set', entityType: 'org', entityId: orgId, description: `Set entitlements of org ${org.name}`, metadata: entitlements })),
      respond: () => json(200, entitlements),
    };
  });
  return response;
});
