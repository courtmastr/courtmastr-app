// POST /public/tournaments/{slug}/live-tickets (ADR-001 O4): a public WebSocket ticket for one tournament. Behind the
// PUBLIC_WS_ENABLED flag, off by default: without it the route answers 404 LIVE_TICKETS_DISABLED and public viewers
// poll the CloudFront live.json. Draft, cancelled and archived tournaments have no public live view.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import { json } from '../../handler-support';
import { errors } from '../../http/problem';
import { LIVE_TICKET_TTL_MS, signLiveTicket } from '../../realtime/live-ticket';
import { isPubliclyVisible } from '../../realtime/visibility';

export default defineHandler('createLiveTicket', async (ctx) => {
  if (!ctx.deps.config.publicWsEnabled) throw errors.notFound('LIVE_TICKETS_DISABLED', 'Live tickets are not enabled; poll the public live read model.');
  const claim = await ctx.deps.table.get(keys.tournamentSlug(ctx.request.pathParams.slug));
  const tournament = typeof claim?.tournamentId === 'string' ? await ctx.deps.repos.tournaments.get(claim.tournamentId) : null;
  if (!tournament || !isPubliclyVisible(tournament)) throw errors.notFound('TOURNAMENT_NOT_FOUND', 'Tournament not found.');
  const expiresAtMs = ctx.now.getTime() + LIVE_TICKET_TTL_MS;
  const ticket = signLiveTicket({ tournamentId: tournament.id, ticketId: ctx.deps.ids.next(), expiresAtMs }, await ctx.deps.secrets.get('volunteerSessionKey'));
  const body: Schema<'LiveTicket'> = { ticket, expiresAt: new Date(expiresAtMs).toISOString(), wsUrl: ctx.deps.config.wsUrl, tournamentId: tournament.id };
  return json(201, body, { 'cache-control': 'no-store' });
});
