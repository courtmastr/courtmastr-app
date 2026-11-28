// PATCH /tournaments/{tournamentId}/sponsors/{sponsorId}.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import type { TournamentSponsorRecord } from '../../data/repositories/tournaments';
import { body, json } from '../../handler-support';
import { sponsorToApi } from '../../serializers';
import { mutateTournament, sponsorNotFound, sponsorsOf } from '../../workspace/tournaments';
import { requireImage } from '../../workspace/uploads';

export default defineHandler('updateTournamentSponsor', async (ctx) => {
  const input = body<Schema<'SponsorUpdate'>>(ctx);
  const { tournamentId, sponsorId } = ctx.request.pathParams;
  const logo = input.logoUploadId
    ? await requireImage(ctx, input.logoUploadId, ['tournament_sponsor_logo'], {
        tournamentId,
      })
    : null;
  const { response } = await mutateTournament(ctx, tournamentId, (t) => {
    const sponsors = sponsorsOf(t);
    const current = sponsors.find((s) => s.id === sponsorId);
    if (!current) throw sponsorNotFound();
    const { website: _website, ...rest } = current;
    const updated: TournamentSponsorRecord = {
      ...rest,
      ...(input.website === null ? {} : { website: input.website ?? current.website }),
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(logo ? { logoUrl: logo.url, logoPath: logo.key } : {}),
    };
    return {
      changes: {
        sponsors: sponsors.map((s) => (s.id === sponsorId ? updated : s)),
      },
      respond: () => json(200, sponsorToApi(updated)),
    };
  });
  return response;
});
