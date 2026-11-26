// DELETE /orgs/{orgId}/sponsors/{sponsorId}.
import { defineHandler } from '../../context';
import { json } from '../../handler-support';
import { mutateOrg, orgSponsorsOf } from '../../workspace/orgs';
import { sponsorNotFound } from '../../workspace/tournaments';

export default defineHandler('removeOrgSponsor', async (ctx) => {
  const { orgId, sponsorId } = ctx.request.pathParams;
  const { response } = await mutateOrg(ctx, orgId, (org) => {
    const sponsors = orgSponsorsOf(org);
    if (!sponsors.some((s) => s.id === sponsorId)) throw sponsorNotFound();
    return { changes: { sponsors: sponsors.filter((s) => s.id !== sponsorId) }, respond: () => json(204, undefined) };
  });
  return response;
});
