// PUT /orgs/{orgId}/slug: claims the new OSLUG item (attribute_not_exists) and releases the old one (only if it
// still names this org) in the transaction that updates the profile (SEC-10: no hijack; one of two racing claims wins).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import { body, json } from '../../handler-support';
import { etag } from '../../middleware/conditional';
import { orgAudit } from '../../workspace/common';
import { mutateOrg, orgToApi, requireOrgProfile, slugTaken } from '../../workspace/orgs';

export default defineHandler('changeOrgSlug', async (ctx) => {
  const { slug } = body<Schema<'OrgSlugChange'>>(ctx);
  const { orgId } = ctx.request.pathParams;
  const current = await requireOrgProfile(ctx, orgId);
  if (current.slug === slug) return json(200, orgToApi(current), { etag: etag(current.ver) });
  const { response } = await mutateOrg(ctx, orgId, (org) => ({
    changes: { slug },
    decorate: (tx) => {
      const now = ctx.now.toISOString();
      tx.put({ ...keys.orgSlug(slug), type: 'OrgSlugClaim', orgId, createdAt: now }, { condition: 'attribute_not_exists(PK)' }, slugTaken);
      tx.delete(keys.orgSlug(org.slug), { condition: 'orgId = :org', values: { ':org': orgId } });
      tx.put(orgAudit(ctx, orgId, { action: 'org_slug_change', entityType: 'org', entityId: orgId, description: `Changed the org slug from ${org.slug} to ${slug}`, metadata: { from: org.slug, to: slug } }));
    },
    respond: (next) => json(200, orgToApi(next), { etag: etag(next.ver) }),
  }));
  return response;
});
