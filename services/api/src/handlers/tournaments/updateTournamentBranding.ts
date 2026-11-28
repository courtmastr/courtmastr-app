// PUT /tournaments/{tournamentId}/branding: sets the logo from a completed tournament_logo upload, or clears it.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body, json } from '../../handler-support';
import { errors } from '../../http/problem';
import { etag } from '../../middleware/conditional';
import { tournamentToApi } from '../../serializers';
import { mutateTournament } from '../../workspace/tournaments';
import { requireImage } from '../../workspace/uploads';

export default defineHandler('updateTournamentBranding', async (ctx) => {
  const input = body<Schema<'BrandingUpdate'>>(ctx);
  const { tournamentId } = ctx.request.pathParams;
  if (input.bannerUploadId !== undefined) throw errors.unprocessable('BANNER_NOT_SUPPORTED', 'Tournaments have a logo only; banners are org branding.');
  const logo = input.logoUploadId
    ? await requireImage(ctx, input.logoUploadId, ['tournament_logo'], {
        tournamentId,
      })
    : null;
  const { response } = await mutateTournament(ctx, tournamentId, () => ({
    changes: {
      tournamentLogo: logo
        ? {
            url: logo.url,
            storagePath: logo.key,
            uploadedAt: ctx.now.toISOString(),
          }
        : null,
    },
    respond: (next) => json(200, tournamentToApi(next), { etag: etag(next.ver) }),
  }));
  return response;
});
