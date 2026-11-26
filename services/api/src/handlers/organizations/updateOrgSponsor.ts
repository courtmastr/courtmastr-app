// PATCH /orgs/{orgId}/sponsors/{sponsorId}.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import type { TournamentSponsorRecord } from '../../data/repositories/tournaments';
import { body, json } from '../../handler-support';
import { sponsorToApi } from '../../serializers';
import { mutateOrg, orgSponsorsOf } from '../../workspace/orgs';
import { sponsorNotFound } from '../../workspace/tournaments';
import { requireImage } from '../../workspace/uploads';

export default defineHandler('updateOrgSponsor', async (ctx) => {
  const input = body<Schema<'SponsorUpdate'>>(ctx);
  const { orgId, sponsorId } = ctx.request.pathParams;
  const logo = input.logoUploadId ? await requireImage(ctx, input.logoUploadId, ['org_sponsor_logo'], { orgId }) : null;
  const { response } = await mutateOrg(ctx, orgId, (org) => {
    const sponsors = orgSponsorsOf(org);
    const current = sponsors.find((s) => s.id === sponsorId);
    if (!current) throw sponsorNotFound();
    const { website: _website, ...rest } = current;
    const updated: TournamentSponsorRecord = {
      ...rest,
      ...(input.website === null ? {} : current.website || input.website ? { website: input.website ?? current.website } : {}),
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(logo ? { logoUrl: logo.url, logoPath: logo.key } : {}),
    };
    return { changes: { sponsors: sponsors.map((s) => (s.id === sponsorId ? updated : s)) }, respond: () => json(200, sponsorToApi(updated)) };
  });
  return response;
});
