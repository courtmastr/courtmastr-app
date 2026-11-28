// PATCH /orgs/{orgId}: allow-listed profile fields (OrganizationUpdate is closed); slug, branding, sponsors and
// suspension have their own commands.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body, json } from '../../handler-support';
import { etag } from '../../middleware/conditional';
import { allowListed, assertTimeZone, normalizeEmailAddress } from '../../workspace/common';
import { ORG_UPDATE_FIELDS, mutateOrg, orgToApi } from '../../workspace/orgs';

export default defineHandler('updateOrganization', async (ctx) => {
  const input = body<Schema<'OrganizationUpdate'>>(ctx);
  const changes: Record<string, unknown> = allowListed(input, ORG_UPDATE_FIELDS);
  if (typeof changes.timezone === 'string') assertTimeZone(changes.timezone);
  if (typeof changes.contactEmail === 'string') changes.contactEmail = normalizeEmailAddress(changes.contactEmail);
  if (typeof changes.name === 'string') changes.name = changes.name.trim();
  const { response } = await mutateOrg(ctx, ctx.request.pathParams.orgId, () => ({
    changes,
    respond: (next) => json(200, orgToApi(next), { etag: etag(next.ver) }),
  }));
  return response;
});
