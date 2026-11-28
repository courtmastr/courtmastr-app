// Linking roster entries the organizer entered to the player's account (PD-2):
// 1. Automatic: the account's verified email equals the global player's email (EMAIL# claim). The global player is
//    claimed (when nobody holds it) and every unlinked roster entry of that player gets the user (USER#u/TPLAYER#).
// 2. Fallback: a player code the desk hands over (PCODE# claim, random, 8 characters) links one roster entry.
// A player is never linked by name alone.
import type { RequestContext } from '../context';
import { keys } from '../data/keys';
import { isConditionalCheckFailed } from '../data/table';
import { transaction, TransactionConflictError } from '../data/transaction';
import { errors } from '../http/problem';
import { normalizeEmailAddress } from './common';
import { getGlobalPlayer, playerIdByEmail } from './global-players';
import { claimShortCode, normalizeShortCode, randomCode } from './short-codes';

export const PLAYER_CODE_LENGTH = 8;

class LinkConflict extends Error {}

/** Links one roster entry to the user (only while nobody holds it). True when the user holds it afterwards. */
const linkRosterEntry = async (ctx: RequestContext, tournamentId: string, playerId: string, userId: string): Promise<boolean> => {
  const now = ctx.now.toISOString();
  try {
    await transaction(ctx.deps.table)
      .update(keys.player(tournamentId, playerId), 'SET userId = :user, updatedAt = :now', {
        condition: 'attribute_exists(PK) AND (attribute_not_exists(userId) OR userId = :null OR userId = :user)',
        values: { ':user': userId, ':now': now, ':null': null },
      }, () => new LinkConflict())
      .put({ ...keys.userTournamentPlayer(userId, tournamentId, playerId), type: 'UserTournamentPlayer', userId, tournamentId, playerId, linkedAt: now })
      .commit();
    return true;
  } catch (err) {
    if (err instanceof LinkConflict || err instanceof TransactionConflictError) return false;
    throw err;
  }
};

/**
 * Links the caller's verified email to the global player that holds it and to that player's unlinked roster entries.
 * Never throws for a missing or foreign identity; returns how many roster entries were newly linked.
 */
export const autoLinkPlayersByEmail = async (ctx: RequestContext, userId: string, email: string | undefined): Promise<number> => {
  if (!email) return 0;
  const found = await playerIdByEmail(ctx, normalizeEmailAddress(email));
  if (!found) return 0;
  let player = await getGlobalPlayer(ctx, found);
  if (player?.mergedIntoPlayerId) player = await getGlobalPlayer(ctx, player.mergedIntoPlayerId);
  if (!player || player.identityStatus === 'merged') return 0;
  if (player.userId && player.userId !== userId) return 0;
  if (!player.userId) {
    // One identity per account: an account already linked to another player keeps that link (merge requests decide).
    const linked = await ctx.deps.repos.users.linkedPlayerId(userId);
    if (linked && linked !== player.id) return 0;
    const now = ctx.now.toISOString();
    try {
      await transaction(ctx.deps.table)
        .update(keys.globalPlayer(player.id), 'SET userId = :user, isVerified = :true, updatedAt = :now ADD ver :one', {
          condition: 'attribute_exists(PK) AND (attribute_not_exists(userId) OR userId = :null)',
          values: { ':user': userId, ':true': true, ':now': now, ':one': 1, ':null': null },
        }, () => new LinkConflict())
        .put({ ...keys.userPlayerLink(userId, player.id), type: 'UserPlayerLink', userId, playerId: player.id, linkedAt: now })
        .commit();
    } catch (err) {
      if (err instanceof LinkConflict || err instanceof TransactionConflictError) return 0;
      throw err;
    }
  }
  const roster = await ctx.deps.table.queryAll({
    IndexName: 'GSI1',
    KeyConditionExpression: 'GSI1PK = :pk AND begins_with(GSI1SK, :prefix)',
    ExpressionAttributeValues: { ':pk': `GPLAYER#${player.id}`, ':prefix': 'TPLAYER#' },
  });
  let linkedCount = 0;
  for (const entry of roster) {
    const holder = typeof entry.userId === 'string' ? entry.userId : null;
    if (holder && holder !== userId) continue;
    if (holder === userId) {
      // Already linked: make sure the reverse link exists (older rows may lack it).
      const link = keys.userTournamentPlayer(userId, String(entry.tournamentId), String(entry.id));
      if (await ctx.deps.table.get(link)) continue;
    }
    if ((await linkRosterEntry(ctx, String(entry.tournamentId), String(entry.id), userId)) && !holder) linkedCount += 1;
  }
  return linkedCount;
};

/** Best effort for read paths (Me, My matches): a failed link must not fail the read. */
export const autoLinkQuietly = async (ctx: RequestContext, userId: string, email: string | undefined): Promise<void> => {
  try {
    await autoLinkPlayersByEmail(ctx, userId, email);
  } catch (err) {
    ctx.logger.warn('automatic player link failed', { userId, error: err instanceof Error ? err.message : String(err) });
  }
};

/** The roster entry's player code (created on first request; the same code afterwards). */
export const ensurePlayerCode = async (ctx: RequestContext, tournamentId: string, playerId: string): Promise<string> => {
  const own = await ctx.deps.table.get(keys.playerLinkCode(tournamentId, playerId), { consistent: true });
  if (typeof own?.code === 'string') return own.code;
  const candidates = Array.from({ length: 5 }, () => randomCode(PLAYER_CODE_LENGTH));
  const code = await claimShortCode(ctx, candidates, keys.playerLinkCodeClaim, (item) => item.tournamentId === tournamentId && item.playerId === playerId, {
    type: 'PlayerLinkCode',
    tournamentId,
    playerId,
  });
  if (!code) throw errors.conflict('PLAYER_CODE_CONTENDED', 'Could not create a player code; try again.');
  try {
    await ctx.deps.table.put({ Item: { ...keys.playerLinkCode(tournamentId, playerId), type: 'PlayerLinkCodeRef', code, createdAt: ctx.now.toISOString() }, ConditionExpression: 'attribute_not_exists(PK)' });
    return code;
  } catch (err) {
    if (!isConditionalCheckFailed(err)) throw err;
    // A concurrent request stored its own code first: answer with that one (the extra claim names the same entry).
    const winner = await ctx.deps.table.get(keys.playerLinkCode(tournamentId, playerId), { consistent: true });
    return typeof winner?.code === 'string' ? winner.code : code;
  }
};

export interface RedeemedPlayerCode {
  readonly tournamentId: string;
  readonly playerId: string;
}

/** Links the roster entry a player code names to the caller. 404 for an unknown code, 409 when another account holds it. */
export const redeemPlayerCode = async (ctx: RequestContext, rawCode: string, userId: string): Promise<RedeemedPlayerCode> => {
  const notFound = (): Error => errors.notFound('PLAYER_CODE_NOT_FOUND', 'No player matches that code.');
  const code = normalizeShortCode(rawCode, PLAYER_CODE_LENGTH);
  if (!code) throw notFound();
  const claim = await ctx.deps.table.get(keys.playerLinkCodeClaim(code), { consistent: true });
  if (typeof claim?.tournamentId !== 'string' || typeof claim.playerId !== 'string') throw notFound();
  const { tournamentId, playerId } = claim;
  const roster = await ctx.deps.repos.players.get(tournamentId, playerId);
  if (!roster) throw notFound();
  if (roster.userId && roster.userId !== userId) throw errors.conflict('PLAYER_ALREADY_LINKED', 'This player is already linked to another account. Ask the organizer.');
  if (!(await linkRosterEntry(ctx, tournamentId, playerId, userId))) {
    throw errors.conflict('PLAYER_ALREADY_LINKED', 'This player is already linked to another account. Ask the organizer.');
  }
  return { tournamentId, playerId };
};
