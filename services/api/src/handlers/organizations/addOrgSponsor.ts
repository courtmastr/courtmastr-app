// POST /orgs/{orgId}/sponsors: a sponsor whose logo is a completed org_sponsor_logo upload of this org.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import type { TournamentSponsorRecord } from '../../data/repositories/tournaments';
import { body, json } from '../../handler-support';
import { errors } from '../../http/problem';
import { sponsorToApi } from '../../serializers';
import { MAX_ORG_SPONSORS, mutateOrg, orgSponsorsOf } from '../../workspace/orgs';
import { requireImage } from '../../workspace/uploads';

export default defineHandler('addOrgSponsor', async (ctx) => {
  const input = body<Schema<'SponsorCreate'>>(ctx);
  const { orgId } = ctx.request.pathParams;
  const logo = await requireImage(ctx, input.logoUploadId, ['org_sponsor_logo'], { orgId });
  const sponsorId = ctx.deps.ids.next();
  const { response } = await mutateOrg(ctx, orgId, (org) => {
    const sponsors = orgSponsorsOf(org);
    if (sponsors.length >= MAX_ORG_SPONSORS) throw errors.conflict('TOO_MANY_SPONSORS', `An org has at most ${MAX_ORG_SPONSORS} sponsors.`);
    const sponsor: TournamentSponsorRecord = {
      id: sponsorId,
      name: input.name,
      logoUrl: logo.url,
      logoPath: logo.key,
      ...(input.website ? { website: input.website } : {}),
      displayOrder: input.displayOrder ?? sponsors.reduce((max, s) => Math.max(max, s.displayOrder + 1), 0),
    };
    return { changes: { sponsors: [...sponsors, sponsor] }, respond: () => json(201, sponsorToApi(sponsor)) };
  });
  return response;
});
