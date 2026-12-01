// POST /public/app-link-resolutions (mobile MVP): what a scanned venue or court QR code opens, with public names
// only. Every failure (signature, expiry, unknown or hidden tournament, deleted court) is the same 404 LINK_INVALID.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body, json } from '../../handler-support';
import { errors } from '../../http/problem';
import { isPubliclyVisible } from '../../realtime/visibility';
import { InvalidAppLink, signingKeys, verifyAppLink, type AppLinkClaims } from '../../workspace/app-links';
import { venueOf } from '../../workspace/venues';

const invalid = () => errors.notFound('LINK_INVALID', 'This QR code is not valid any more. Ask the desk for a new one.');

export default defineHandler('resolveAppLink', async (ctx) => {
  const { code } = body<Schema<'AppLinkResolveRequest'>>(ctx);
  let claims: AppLinkClaims;
  try {
    claims = verifyAppLink(code, signingKeys(await ctx.deps.secrets.get('volunteerSessionKey')), ctx.now.getTime());
  } catch (err) {
    if (err instanceof InvalidAppLink) throw invalid();
    throw err;
  }
  const tournament = await ctx.deps.repos.tournaments.get(claims.tournamentId);
  if (!tournament || !isPubliclyVisible(tournament)) throw invalid();
  const court = claims.courtId ? await ctx.deps.repos.courts.get(await venueOf(ctx, tournament), claims.courtId) : null;
  if (claims.courtId && !court) throw invalid();
  const view: Schema<'PublicAppLink'> = {
    kind: claims.kind,
    tournamentId: tournament.id,
    slug: tournament.slug,
    tournamentName: tournament.name,
    courtId: court?.id ?? null,
    courtName: court?.name ?? null,
    expiresAt: new Date(claims.expiresAtMs).toISOString(),
  };
  return json(200, view, { 'cache-control': 'no-store' });
});
