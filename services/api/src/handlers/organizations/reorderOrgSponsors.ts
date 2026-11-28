// PUT /orgs/{orgId}/sponsors/order: sponsorIds must name every sponsor exactly once.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body, json } from '../../handler-support';
import { sponsorToApi } from '../../serializers';
import { reorder } from '../../workspace/common';
import { mutateOrg, orgSponsorsOf } from '../../workspace/orgs';

export default defineHandler('reorderOrgSponsors', async (ctx) => {
  const { sponsorIds } = body<Schema<'SponsorOrder'>>(ctx);
  const { response } = await mutateOrg(ctx, ctx.request.pathParams.orgId, (org) => {
    const ordered = reorder(orgSponsorsOf(org), sponsorIds, 'sponsorIds').map((s, displayOrder) => ({ ...s, displayOrder }));
    return { changes: { sponsors: ordered }, respond: () => json(200, ordered.map(sponsorToApi)) };
  });
  return response;
});
