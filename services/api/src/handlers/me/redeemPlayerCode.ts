// POST /me/player-links: links the caller to the roster entry a player code names (PD-2 fallback for a different
// email). Never by name. Replaying the same code is harmless. 404 PLAYER_CODE_NOT_FOUND, 409 PLAYER_ALREADY_LINKED.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body, liveCallerUserId, json } from '../../handler-support';
import { redeemPlayerCode } from '../../workspace/player-links';

export default defineHandler('redeemPlayerCode', async (ctx) => {
  const { code } = body<Schema<'PlayerCodeRedeemRequest'>>(ctx);
  const { tournamentId, playerId } = await redeemPlayerCode(ctx, code, await liveCallerUserId(ctx));
  const [tournament, player] = await Promise.all([ctx.deps.repos.tournaments.get(tournamentId), ctx.deps.repos.players.get(tournamentId, playerId)]);
  const result: Schema<'PlayerLinkResult'> = {
    tournamentId,
    playerId,
    tournamentName: tournament?.name ?? '',
    playerName: player ? `${player.firstName} ${player.lastName}`.trim() : '',
  };
  return json(200, result);
});
