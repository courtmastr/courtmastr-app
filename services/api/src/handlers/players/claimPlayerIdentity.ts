// POST /players/{playerId}/claim: links the caller to the player when the player's email equals the caller's
// verified email; otherwise the caller must file a merge request. One user per player (conditional on userId).
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import { liveCallerUserId, json, userPrincipal } from '../../handler-support';
import { errors } from '../../http/problem';
import { mutateItem, normalizeEmailAddress } from '../../workspace/common';
import { getGlobalContact, getGlobalPlayer, type GlobalPlayerRecord } from '../../workspace/global-players';

export default defineHandler('claimPlayerIdentity', async (ctx) => {
  const { playerId } = ctx.request.pathParams;
  const userId = await liveCallerUserId(ctx);
  const verified = userPrincipal(ctx).email;
  const player = await getGlobalPlayer(ctx, playerId);
  if (!player) throw errors.notFound('PLAYER_NOT_FOUND', 'Player not found.');
  if (player.userId === userId) return json(200, { playerId, userId, isVerified: player.isVerified });
  if (player.userId) throw errors.conflict('PLAYER_ALREADY_CLAIMED', 'Another account already holds this player identity; file a merge request.');
  if (player.identityStatus === 'merged') throw errors.conflict('PLAYER_MERGED', 'The player was merged; claim the surviving player.');
  const email = (await getGlobalContact(ctx, playerId)).email ?? player.emailClaim;
  if (!verified || !email || normalizeEmailAddress(verified) !== normalizeEmailAddress(email)) {
    throw errors.unprocessable('EMAIL_NOT_MATCHING', "The player's email does not match your verified email; file a merge request instead.");
  }
  const { response } = await mutateItem<GlobalPlayerRecord>(ctx, {
    key: keys.globalPlayer(playerId),
    load: () => getGlobalPlayer(ctx, playerId),
    notFound: () => errors.notFound('PLAYER_NOT_FOUND', 'Player not found.'),
    build: () => ({
      changes: { userId, isVerified: true },
      extraCondition: 'attribute_not_exists(userId) OR userId = :noUser',
      extraValues: { ':noUser': null },
      onConflict: () => errors.conflict('PLAYER_ALREADY_CLAIMED', 'The player was claimed concurrently.'),
      decorate: (tx) => tx.put({ ...keys.userPlayerLink(userId, playerId), type: 'UserPlayerLink', userId, playerId, linkedAt: ctx.now.toISOString() }),
      respond: () => json(200, { playerId, userId, isVerified: true }),
    }),
  });
  return response;
});
