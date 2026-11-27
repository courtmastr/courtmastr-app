// POST /orgs/{orgId}/players/upserts (INT-05): a facility's member sync. Each row is keyed by its externalRef
// (an ExternalRefClaim of entity type `player` in this org, INT-03):
//   - a live claim names the global player: names and skill are updated unless the player has claimed their own
//     identity (a linked user keeps their name); email is the identity key and is not changed by a sync;
//   - no claim: the player holding the email claim is linked, or a new global player is created, and the claim is put.
// Rows run in order; one row's failure never stops the batch. dryRun reads only. Contact data is never returned.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import { transaction } from '../../data/transaction';
import { body, callerActorId, json } from '../../handler-support';
import { ApiError } from '../../http/problem';
import { orgAudit } from '../../workspace/common';
import { liveClaim, prepareClaims } from '../../workspace/external-refs';
import { claimableEmail, findOrCreateGlobalPlayer, getGlobalPlayer, playerIdByEmail, profileItem, type GlobalPlayerRecord } from '../../workspace/global-players';

type Row = Schema<'OrgPlayerUpsertRow'>;
type RowResult = Schema<'OrgPlayerUpsertRowResult'>;
type Result = Schema<'OrgPlayerUpsertResult'>;

/** The survivor of a merged identity (one hop is enough: executeMerge always points at an active player). */
const resolvePlayer = async (ctx: Parameters<typeof getGlobalPlayer>[0], playerId: string): Promise<GlobalPlayerRecord | null> => {
  const player = await getGlobalPlayer(ctx, playerId);
  if (player?.identityStatus === 'merged' && player.mergedIntoPlayerId) return getGlobalPlayer(ctx, player.mergedIntoPlayerId);
  return player;
};

export default defineHandler('upsertOrgPlayers', async (ctx) => {
  const { orgId } = ctx.request.pathParams;
  const input = body<Schema<'OrgPlayerUpsertRequest'>>(ctx);
  const dryRun = input.dryRun === true;
  const actorId = callerActorId(ctx);
  const result: Result = { dryRun, created: 0, linked: 0, updated: 0, unchanged: 0, failed: 0, results: [] };
  const seen = new Set<string>();

  const runRow = async (row: Row, index: number): Promise<RowResult> => {
    const ref = row.externalRef;
    const base = { index, externalId: ref.externalId };
    const seenKey = `${ref.system}#${ref.externalId}`;
    if (seen.has(seenKey)) return { ...base, status: 'failed', code: 'DUPLICATE_ROW', detail: 'The batch already has a row with this externalRef.' };
    seen.add(seenKey);
    const firstName = row.firstName.trim();
    const lastName = row.lastName.trim();
    if (!firstName || !lastName) return { ...base, status: 'failed', code: 'EMPTY_NAME', detail: 'firstName and lastName must not be blank.' };

    const claim = await liveClaim(ctx, orgId, 'player', ref);
    if (claim) {
      const player = await resolvePlayer(ctx, claim.entityId);
      if (!player) return { ...base, status: 'failed', code: 'PLAYER_NOT_FOUND', detail: 'The linked player no longer exists.' };
      if (player.id !== claim.entityId && !dryRun) await transaction(ctx.deps.table).put(...claimRepoint(orgId, ref, player.id, ctx.now.toISOString())).commit();
      const skillLevel = row.skillLevel ?? player.skillLevel ?? undefined;
      const same = player.firstName === firstName && player.lastName === lastName && (player.skillLevel ?? undefined) === skillLevel;
      // A player who claimed their identity owns their name; the sync never overwrites it.
      if (same || player.userId) return { ...base, status: 'unchanged', playerId: player.id };
      if (!dryRun) {
        const next: GlobalPlayerRecord = { ...player, firstName, lastName, ...(skillLevel !== undefined ? { skillLevel } : {}), ver: player.ver + 1, updatedAt: ctx.now.toISOString() };
        await transaction(ctx.deps.table)
          .put(profileItem(next), { condition: '#ver = :ver', names: { '#ver': 'ver' }, values: { ':ver': player.ver } })
          .commit();
      }
      return { ...base, status: 'updated', playerId: player.id };
    }

    const email = claimableEmail(row.email);
    if (dryRun) {
      const existingId = await playerIdByEmail(ctx, email);
      return existingId ? { ...base, status: 'linked', playerId: existingId } : { ...base, status: 'created' };
    }
    const { player, created } = await findOrCreateGlobalPlayer(ctx, { firstName, lastName, email, phone: row.phone, skillLevel: row.skillLevel }, actorId);
    const decorate = await prepareClaims(ctx, orgId, { entityType: 'player', entityId: player.id }, [ref]);
    const tx = transaction(ctx.deps.table).conditionCheck(keys.globalPlayer(player.id), { condition: 'attribute_exists(PK)' });
    decorate(tx);
    await tx.commit();
    return { ...base, status: created ? 'created' : 'linked', playerId: player.id };
  };

  for (const [index, row] of input.players.entries()) {
    let rowResult: RowResult;
    try {
      rowResult = await runRow(row, index);
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      rowResult = { index, externalId: row.externalRef.externalId, status: 'failed', code: err.code, detail: err.detail ?? err.message };
    }
    result.results.push(rowResult);
    result[rowResult.status] += 1;
  }

  if (!dryRun) {
    await transaction(ctx.deps.table)
      .put(
        orgAudit(ctx, orgId, {
          action: 'org_player_upsert',
          entityType: 'organization',
          entityId: orgId,
          description: `Player sync: ${result.created} created, ${result.linked} linked, ${result.updated} updated, ${result.failed} failed`,
          metadata: { created: result.created, linked: result.linked, updated: result.updated, unchanged: result.unchanged, failed: result.failed },
        }),
      )
      .commit();
  }
  return json(200, result);
});

/** Points a player claim at the survivor of a merge (the claimed id was merged away). */
const claimRepoint = (orgId: string, ref: Schema<'ExternalRef'>, playerId: string, now: string): Parameters<ReturnType<typeof transaction>['put']> => [
  {
    ...keys.externalRef(orgId, 'player', ref.system, ref.externalId),
    type: 'ExternalRefClaim',
    orgId,
    system: ref.system,
    externalId: ref.externalId,
    entityType: 'player',
    entityId: playerId,
    claimedAt: now,
  },
];
