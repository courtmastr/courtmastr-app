// POST /tournaments/{tournamentId}/players/{playerId}/link-code: the roster entry's player code (created on first
// request, then stable). The desk hands it to a player whose account email differs from the roster email (PD-2).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { json } from '../../handler-support';
import { errors } from '../../http/problem';
import { ensurePlayerCode } from '../../workspace/player-links';
import { formatShortCode } from '../../workspace/short-codes';

export default defineHandler('createPlayerLinkCode', async (ctx) => {
  const { tournamentId, playerId } = ctx.request.pathParams;
  const player = await ctx.deps.repos.players.get(tournamentId, playerId);
  if (!player) throw errors.notFound('PLAYER_NOT_FOUND', 'Player not found.');
  const code = await ensurePlayerCode(ctx, tournamentId, playerId);
  const result: Schema<'PlayerLinkCode'> = { tournamentId, playerId, code, displayCode: formatShortCode(code) };
  return json(200, result, { 'cache-control': 'private, no-store' });
});
