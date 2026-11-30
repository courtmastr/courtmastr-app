// POST /tournaments/{tournamentId}/players: a roster entry. A given globalPlayerId must name an active global player;
// otherwise an email finds or creates the global identity (EMAIL# claim, SEC-10) and links it, with its user; without
// an email an unclaimed global player is created, so every roster entry is a person (slice 2a).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import type { TournamentPlayerContact, TournamentPlayerRecord } from '../../data/repositories';
import { body, callerActorId, json, nowIso, withIdempotency } from '../../handler-support';
import { loadTournament } from '../../matches/support';
import { playerToApi } from '../../views/workspace';
import { normalizeEmailAddress } from '../../workspace/common';
import { findOrCreateGlobalPlayer, getGlobalPlayer, putUnclaimedGlobalPlayer, unclaimedGlobalPlayer, type GlobalPlayerRecord } from '../../workspace/global-players';
import { assertLinkableGlobalPlayer } from '../../workspace/tournament-players';

export default defineHandler('createTournamentPlayer', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  const input = body<Schema<'PlayerCreate'>>(ctx);
  const tournament = await loadTournament(ctx, tournamentId);
  let globalPlayerId = input.globalPlayerId ?? null;
  // Every roster entry is a person (slice 2a): without a global player or an email it gets a new unclaimed one,
  // written in the roster entry's transaction (no user to look up, no orphan identity if the roster write fails).
  let unclaimed: GlobalPlayerRecord | null = null;
  if (globalPlayerId) await assertLinkableGlobalPlayer(ctx, globalPlayerId);
  else if (input.email) {
    const found = await findOrCreateGlobalPlayer(ctx, { firstName: input.firstName, lastName: input.lastName, email: input.email, phone: input.phone, skillLevel: input.skillLevel }, callerActorId(ctx));
    globalPlayerId = found.player.id;
  } else {
    unclaimed = unclaimedGlobalPlayer(
      ctx,
      { firstName: input.firstName, lastName: input.lastName, skillLevel: input.skillLevel, ...(tournament.orgId ? { sourceOrgId: tournament.orgId } : {}) },
      callerActorId(ctx),
    );
    globalPlayerId = unclaimed.id;
  }
  const linkedUser = globalPlayerId && !unclaimed ? ((await getGlobalPlayer(ctx, globalPlayerId))?.userId ?? null) : null;
  const now = nowIso(ctx);
  const record: TournamentPlayerRecord = {
    id: ctx.deps.ids.next(),
    tournamentId,
    firstName: input.firstName,
    lastName: input.lastName,
    ...(input.skillLevel !== undefined ? { skillLevel: input.skillLevel } : {}),
    globalPlayerId,
    userId: linkedUser,
    createdAt: now,
    updatedAt: now,
  };
  const contact: TournamentPlayerContact = { ...(input.email !== undefined ? { email: normalizeEmailAddress(input.email) } : {}), ...(input.phone !== undefined ? { phone: input.phone } : {}) };
  const response = json(201, playerToApi(record, contact), { location: `/v1/tournaments/${tournamentId}/players/${record.id}` });
  await ctx.deps.repos.players.create(record, contact, (tx) => {
    if (unclaimed) putUnclaimedGlobalPlayer(tx, unclaimed, { phone: input.phone });
    if (linkedUser) tx.put({ ...keys.userTournamentPlayer(linkedUser, tournamentId, record.id), type: 'UserTournamentPlayer', userId: linkedUser, tournamentId, playerId: record.id, linkedAt: now });
    withIdempotency(ctx, response)(tx);
  });
  return response;
});
