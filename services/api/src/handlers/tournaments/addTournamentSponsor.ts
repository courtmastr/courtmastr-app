// POST /tournaments/{tournamentId}/sponsors: a sponsor whose logo is a completed tournament_sponsor_logo upload.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import type { TournamentSponsorRecord } from '../../data/repositories/tournaments';
import { body, json } from '../../handler-support';
import { errors } from '../../http/problem';
import { sponsorToApi } from '../../serializers';
import { MAX_SPONSORS, mutateTournament, sponsorsOf } from '../../workspace/tournaments';
import { requireImage } from '../../workspace/uploads';

export default defineHandler('addTournamentSponsor', async (ctx) => {
  const input = body<Schema<'SponsorCreate'>>(ctx);
  const { tournamentId } = ctx.request.pathParams;
  const logo = await requireImage(ctx, input.logoUploadId, ['tournament_sponsor_logo'], { tournamentId });
  const sponsorId = ctx.deps.ids.next();
  const { response } = await mutateTournament(ctx, tournamentId, (t) => {
    const sponsors = sponsorsOf(t);
    if (sponsors.length >= MAX_SPONSORS) throw errors.conflict('TOO_MANY_SPONSORS', `A tournament has at most ${MAX_SPONSORS} sponsors.`);
    const sponsor: TournamentSponsorRecord = {
      id: sponsorId,
      name: input.name,
      logoUrl: logo.url,
      logoPath: logo.key,
      ...(input.website ? { website: input.website } : {}),
      displayOrder: input.displayOrder ?? sponsors.reduce((max, s) => Math.max(max, s.displayOrder + 1), 0),
    };
    return {
      changes: { sponsors: [...sponsors, sponsor] },
      respond: () => json(201, sponsorToApi(sponsor)),
    };
  });
  return response;
});
