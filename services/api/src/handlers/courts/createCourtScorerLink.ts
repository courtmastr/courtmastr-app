// POST /tournaments/{tournamentId}/courts/{courtId}/scorer-links (mobile MVP): the signed, expiring link for the
// court QR sticker that opens Scorer mode on this court. Not a credential; stateless.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body, json } from '../../handler-support';
import { errors } from '../../http/problem';
import { loadTournament } from '../../matches/support';
import { APP_LINK_HOURS, appLinkUrl, signAppLink, signingKeys } from '../../workspace/app-links';

export default defineHandler('createCourtScorerLink', async (ctx) => {
  const { tournamentId, courtId } = ctx.request.pathParams;
  const input = body<Schema<'AppLinkCreate'> | undefined>(ctx) ?? {};
  await loadTournament(ctx, tournamentId);
  if (!(await ctx.deps.repos.courts.get(tournamentId, courtId))) throw errors.notFound('COURT_NOT_FOUND', 'Court not found.');
  const expiresAtMs = ctx.now.getTime() + (input.validHours ?? APP_LINK_HOURS.court_scorer.default) * 3600_000;
  const [key] = signingKeys(await ctx.deps.secrets.get('volunteerSessionKey'));
  const code = signAppLink({ kind: 'court_scorer', tournamentId, courtId, expiresAtMs }, key);
  const link: Schema<'AppLink'> = { kind: 'court_scorer', code, url: appLinkUrl(ctx.deps.config.appOrigins, code), tournamentId, courtId, expiresAt: new Date(expiresAtMs).toISOString() };
  return json(201, link, { 'cache-control': 'no-store' });
});
