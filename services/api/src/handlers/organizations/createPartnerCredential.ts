// POST /orgs/{orgId}/partner-credentials (org admins only): issues a partner API key. The key is in this response
// and nowhere else: the table keeps SHA-256(secret), the audit entry names the credential, and the operation
// declares no Idempotency-Key, so no idempotency record ever stores the response.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body, callerUserId, json } from '../../handler-support';
import { errors } from '../../http/problem';
import { NO_STORE, partnerCredentialToApi } from '../../views/partner-credentials';
import { cleanText, orgAudit } from '../../workspace/common';

export default defineHandler('createPartnerCredential', async (ctx) => {
  const { orgId } = ctx.request.pathParams;
  const input = body<Schema<'PartnerCredentialCreate'>>(ctx);
  const name = cleanText(input.name, 80);
  if (!name) throw errors.unprocessable('EMPTY_NAME', 'The credential name is empty.');
  const issued = await ctx.deps.partnerCredentials.create({ orgId, name, scope: input.scope, createdBy: callerUserId(ctx) }, (tx, credential) => {
    tx.put(
      orgAudit(ctx, orgId, {
        action: 'partner_credential_create',
        entityType: 'partner_credential',
        entityId: credential.id,
        description: `Created partner credential ${credential.id} (${credential.scope})`,
        metadata: { scope: credential.scope },
      }),
    );
  });
  const result: Schema<'PartnerCredentialIssued'> = { credential: partnerCredentialToApi(issued.credential), token: issued.token };
  return json(201, result, { ...NO_STORE, location: `/v1/orgs/${orgId}/partner-credentials` });
});
