// Tournament roster reads and writes (SEC-09): PLAYER# items are public-safe, PII#PLAYER# items hold the contact
// the registrant gave this tournament. Contact goes only to organizer-level callers, never to check-in staff.
import type { RequestContext } from '../context';
import { keys } from '../data/keys';
import type { TournamentPlayerContact } from '../data/repositories';
import { errors } from '../http/problem';
import { isPlatformAdmin } from './access';
import { getGlobalPlayer } from './global-players';

/** Organizer-level grants see tournament contact data; tournament:checkin (and volunteers) do not. */
export const mayReadTournamentContact = (ctx: RequestContext): boolean => {
  const term = ctx.authz.grantedBy;
  return isPlatformAdmin(ctx) || term === 'org:admin' || term === 'tournament:organizer';
};

export const tournamentContacts = async (ctx: RequestContext, tournamentId: string): Promise<Map<string, TournamentPlayerContact>> => {
  const items = await ctx.deps.table.queryAll({
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
    ExpressionAttributeValues: { ':pk': keys.tournamentPartition(tournamentId), ':prefix': keys.playerContactPrefix },
    ConsistentRead: true,
  });
  return new Map(
    items.map((item) => [
      String(item.SK).slice(keys.playerContactPrefix.length),
      { ...(typeof item.email === 'string' ? { email: item.email } : {}), ...(typeof item.phone === 'string' ? { phone: item.phone } : {}) },
    ]),
  );
};

/** A globalPlayerId given by the caller must name an active (unmerged) global player. */
export const assertLinkableGlobalPlayer = async (ctx: RequestContext, globalPlayerId: string): Promise<void> => {
  const player = await getGlobalPlayer(ctx, globalPlayerId);
  if (!player) throw errors.unprocessable('GLOBAL_PLAYER_NOT_FOUND', 'globalPlayerId does not name a player.');
  if (player.identityStatus === 'merged') throw errors.unprocessable('GLOBAL_PLAYER_MERGED', `The player was merged into ${player.mergedIntoPlayerId ?? 'another player'}.`);
};
