// GET /orgs/{orgId}/partner-credentials (org admins only): metadata of the org's partner API keys. Reads the
// metadata items only; the secret hash lives on a separate item this handler never touches.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { json } from '../../handler-support';
import { partnerCredentialToApi } from '../../views/partner-credentials';
import { requireOrgProfile } from '../../workspace/orgs';

export default defineHandler('listPartnerCredentials', async (ctx) => {
  const { orgId } = ctx.request.pathParams;
  await requireOrgProfile(ctx, orgId);
  const result: Schema<'PartnerCredentialList'> = { items: (await ctx.deps.partnerCredentials.list(orgId)).map(partnerCredentialToApi) };
  return json(200, result);
});
