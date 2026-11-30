// POST /public/tournaments/{slug}/live-tickets (ADR-001 O4, spec 01): a public WebSocket ticket for one tournament.
// Live push to phone and web viewers needs the liveScores entitlement; a venue display's key earns a ticket on every
// tournament (claim `d`, one connection counter per display). A wrong or revoked key is treated as no key. Without
// PUBLIC_WS_ENABLED (the global kill switch) the route answers 404 LIVE_TICKETS_DISABLED. Draft, cancelled and
// archived tournaments have no public live view.
import { createHash } from 'node:crypto';
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import { json } from '../../handler-support';
import { errors } from '../../http/problem';
import { enforceSubjectRateLimit } from '../../middleware/rate-limit';
import { loadLiveAccess } from '../../realtime/entitlements';
import { LIVE_TICKET_TTL_MS, signLiveTicket } from '../../realtime/live-ticket';
import { isPubliclyVisible } from '../../realtime/visibility';
import { verifyDisplayKey } from '../../workspace/displays';

/** Ticket requests per display key per minute, so a leaked key cannot fan out (spec 01). */
const DISPLAY_KEY_LIMIT = { key: 'displayKey', limit: 10, windowSeconds: 60 } as const;

export default defineHandler('createLiveTicket', async (ctx) => {
  if (!ctx.deps.config.publicWsEnabled) throw errors.notFound('LIVE_TICKETS_DISABLED', 'Live tickets are not enabled; poll the public live read model.');
  const claim = await ctx.deps.table.get(keys.tournamentSlug(ctx.request.pathParams.slug));
  const tournament = typeof claim?.tournamentId === 'string' ? await ctx.deps.repos.tournaments.get(claim.tournamentId) : null;
  if (!tournament || !isPubliclyVisible(tournament)) throw errors.notFound('TOURNAMENT_NOT_FOUND', 'Tournament not found.');
  const displayKey = (ctx.request.body as Schema<'LiveTicketRequest'> | undefined)?.displayKey;
  let displayId: string | undefined;
  if (displayKey) {
    const subject = `dk:${createHash('sha256').update(displayKey).digest('hex').slice(0, 16)}`;
    await enforceSubjectRateLimit('createLiveTicketDisplay', DISPLAY_KEY_LIMIT, subject, ctx.deps);
    displayId = (await verifyDisplayKey(ctx.deps.table, tournament.id, displayKey))?.id;
  }
  const access = await loadLiveAccess(ctx.deps, tournament.id);
  // A display past the free limit (after a downgrade) earns nothing, like a wrong key.
  if (displayId && !access.activeDisplays.has(displayId)) displayId = undefined;
  if (!displayId && !access.liveScores) {
    throw errors.notFound('LIVE_SCORES_NOT_ENABLED', 'Live scores are not enabled for this tournament; poll the public live read model.');
  }
  const expiresAtMs = ctx.now.getTime() + LIVE_TICKET_TTL_MS;
  // Every ticket of one display shares its id, so the display's connection counter caps all of them together.
  const ticketId = displayId ? `d_${displayId}` : ctx.deps.ids.next();
  const ticket = signLiveTicket({ tournamentId: tournament.id, ticketId, expiresAtMs, ...(displayId ? { displayId } : {}) }, await ctx.deps.secrets.get('volunteerSessionKey'));
  const body: Schema<'LiveTicket'> = { ticket, expiresAt: new Date(expiresAtMs).toISOString(), wsUrl: ctx.deps.config.wsUrl, tournamentId: tournament.id };
  return json(201, body, { 'cache-control': 'no-store' });
});
