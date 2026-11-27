// DELETE /orgs/{orgId}/partner-credentials/{credentialId} (org admins only): deletes the secret hash and marks the
// credential revoked in one transaction. The key answers 401 from the next request on. Idempotent.
import { defineHandler } from '../../context';
import { callerUserId } from '../../handler-support';
import { orgAudit } from '../../workspace/common';

export default defineHandler('revokePartnerCredential', async (ctx) => {
  const { orgId, credentialId } = ctx.request.pathParams;
  await ctx.deps.partnerCredentials.revoke(orgId, credentialId, callerUserId(ctx), (tx) => {
    tx.put(
      orgAudit(ctx, orgId, {
        action: 'partner_credential_revoke',
        entityType: 'partner_credential',
        entityId: credentialId,
        description: `Revoked partner credential ${credentialId}`,
      }),
    );
  });
  return { status: 204 };
});
