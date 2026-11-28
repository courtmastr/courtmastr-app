// GET /orgs/{orgId} (staff view).
import { defineHandler } from '../../context';
import { json } from '../../handler-support';
import { etag } from '../../middleware/conditional';
import { orgToApi, requireOrgProfile } from '../../workspace/orgs';

export default defineHandler('getOrganization', async (ctx) => {
  const org = await requireOrgProfile(ctx, ctx.request.pathParams.orgId);
  return json(200, orgToApi(org), { etag: etag(org.ver) });
});
