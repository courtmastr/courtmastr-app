// PUT /orgs/{orgId}/branding: logo (org_logo) and banner (org_banner) from completed uploads of this org; null clears.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body, json } from '../../handler-support';
import { etag } from '../../middleware/conditional';
import { mutateOrg, orgToApi } from '../../workspace/orgs';
import { requireImage } from '../../workspace/uploads';

export default defineHandler('updateOrgBranding', async (ctx) => {
  const input = body<Schema<'BrandingUpdate'>>(ctx);
  const { orgId } = ctx.request.pathParams;
  const now = ctx.now.toISOString();
  const image = async (uploadId: string | null | undefined, purpose: 'org_logo' | 'org_banner'): Promise<Record<string, unknown> | null | undefined> => {
    if (uploadId === undefined) return undefined;
    if (uploadId === null) return null;
    const ref = await requireImage(ctx, uploadId, [purpose], { orgId });
    return { url: ref.url, storagePath: ref.key, uploadedAt: now };
  };
  const [logo, banner] = await Promise.all([image(input.logoUploadId, 'org_logo'), image(input.bannerUploadId, 'org_banner')]);
  const changes: Record<string, unknown> = {};
  if (logo !== undefined) changes.logo = logo;
  if (banner !== undefined) changes.banner = banner;
  const { response } = await mutateOrg(ctx, orgId, () => ({ changes, respond: (next) => json(200, orgToApi(next), { etag: etag(next.ver) }) }));
  return response;
});
