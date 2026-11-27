// POST /tournaments/{tournamentId}/venue-check-in-codes (mobile MVP): the signed, expiring code for the desk QR
// poster that players scan to self check in. Stateless: no table write.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body, json } from '../../handler-support';
import { errors } from '../../http/problem';
import { loadTournament } from '../../matches/support';
import { APP_LINK_HOURS, appLinkUrl, signAppLink, signingKeys } from '../../workspace/app-links';

export default defineHandler('createVenueCheckInCode', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  const input = body<Schema<'AppLinkCreate'> | undefined>(ctx) ?? {};
  const limits = APP_LINK_HOURS.venue_check_in;
  if (input.validHours !== undefined && input.validHours > limits.max) throw errors.unprocessable('VALID_HOURS_TOO_LONG', `A venue code works at most ${limits.max} hours.`);
  await loadTournament(ctx, tournamentId);
  const expiresAtMs = ctx.now.getTime() + (input.validHours ?? limits.default) * 3600_000;
  const [key] = signingKeys(await ctx.deps.secrets.get('volunteerSessionKey'));
  const code = signAppLink({ kind: 'venue_check_in', tournamentId, courtId: null, expiresAtMs }, key);
  const link: Schema<'AppLink'> = { kind: 'venue_check_in', code, url: appLinkUrl(ctx.deps.config.appOrigins, code), tournamentId, courtId: null, expiresAt: new Date(expiresAtMs).toISOString() };
  return json(201, link, { 'cache-control': 'no-store' });
});
