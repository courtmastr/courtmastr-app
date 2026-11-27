// POST /orgs/{orgId}/partner-credentials/{credentialId}/rotate (org admins only): a new secret replaces the stored
// hash in one transaction, so the previous key answers 401 from the next request on. The new key is returned once.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { json } from '../../handler-support';
import { NO_STORE, partnerCredentialToApi } from '../../views/partner-credentials';
import { orgAudit } from '../../workspace/common';

export default defineHandler('rotatePartnerCredential', async (ctx) => {
  const { orgId, credentialId } = ctx.request.pathParams;
  const issued = await ctx.deps.partnerCredentials.rotate(orgId, credentialId, (tx, credential) => {
    tx.put(
      orgAudit(ctx, orgId, {
        action: 'partner_credential_rotate',
        entityType: 'partner_credential',
        entityId: credential.id,
        description: `Rotated the secret of partner credential ${credential.id}`,
      }),
    );
  });
  const result: Schema<'PartnerCredentialIssued'> = { credential: partnerCredentialToApi(issued.credential), token: issued.token };
  return json(200, result, NO_STORE);
});
