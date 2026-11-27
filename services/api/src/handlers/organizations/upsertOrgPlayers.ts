// POST /orgs/{orgId}/players/upserts (INT-05): a facility's member sync. Each row is keyed by its externalRef
// (an ExternalRefClaim of entity type `player` in this org, INT-03):
//   - a live claim names the global player: names and skill are updated unless the player has claimed their own
//     identity (a linked user keeps their name); email is the identity key and is not changed by a sync;
//   - no claim: the player holding the email claim is linked, or a new global player is created, and the claim is put.
// Reads are batched up front (claims, the players they name, then the email claims of unclaimed rows), a new player
// and its ref claim are one transaction, and rows are written with bounded concurrency, so a 500-row sync stays well
// inside the API Lambda timeout on real DynamoDB. Rows are independent (duplicate refs
// are refused before any write); one row's failure never stops the batch. dryRun reads only. No contact data is
// ever returned.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler, type RequestContext } from '../../context';
import { keys } from '../../data/keys';
import type { Item } from '../../data/table';
import { transaction } from '../../data/transaction';
import { body, callerActorId, json } from '../../handler-support';
import { ApiError } from '../../http/problem';
import { orgAudit, withoutKeys } from '../../workspace/common';
import { addClaimPut, prepareClaims } from '../../workspace/external-refs';
import { claimableEmail, findOrCreateGlobalPlayer, getGlobalPlayer, playerIdByEmail, profileItem, type GlobalPlayerRecord } from '../../workspace/global-players';
import { isClaimableEmail } from '../../data/keys';
import { normalizeEmailAddress } from '../../workspace/common';

type Row = Schema<'OrgPlayerUpsertRow'>;
type RowResult = Schema<'OrgPlayerUpsertRowResult'>;
type Result = Schema<'OrgPlayerUpsertResult'>;

/** Rows written at once. Each row is one or two small transactions. */
export const UPSERT_CONCURRENCY = 16;

const refKey = (ref: Schema<'ExternalRef'>): string => `${ref.system}#${ref.externalId}`;

/** Runs `work` over `items` with at most `limit` in flight; results keep the input order. */
const mapLimited = async <T, R>(items: readonly T[], limit: number, work: (item: T, index: number) => Promise<R>): Promise<R[]> => {
  const out = new Array<R>(items.length);
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < items.length) {
      const index = next;
      next += 1;
      out[index] = await work(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return out;
};

/** Points a player claim at the survivor of a merge (the claimed id was merged away). */
const repointClaim = (ctx: RequestContext, orgId: string, ref: Schema<'ExternalRef'>, playerId: string): Promise<void> =>
  transaction(ctx.deps.table)
    .put({
      ...keys.externalRef(orgId, 'player', ref.system, ref.externalId),
      type: 'ExternalRefClaim',
      orgId,
      system: ref.system,
      externalId: ref.externalId,
      entityType: 'player',
      entityId: playerId,
      claimedAt: ctx.now.toISOString(),
    })
    .commit();

export default defineHandler('upsertOrgPlayers', async (ctx) => {
  const { orgId } = ctx.request.pathParams;
  const input = body<Schema<'OrgPlayerUpsertRequest'>>(ctx);
  const dryRun = input.dryRun === true;
  const actorId = callerActorId(ctx);
  const rows = input.players;

  // Duplicate refs in one batch: the first row wins, later ones fail before anything is written.
  const firstIndex = new Map<string, number>();
  rows.forEach((row, index) => {
    if (!firstIndex.has(refKey(row.externalRef))) firstIndex.set(refKey(row.externalRef), index);
  });

  // Batched reads: every claim, then every player a claim names.
  const claimItems = await ctx.deps.table.batchGet(
    [...firstIndex.values()].map((i) => keys.externalRef(orgId, 'player', rows[i].externalRef.system, rows[i].externalRef.externalId)),
    { consistent: true },
  );
  const claims = new Map<string, string>(claimItems.map((item) => [`${String(item.system)}#${String(item.externalId)}`, String(item.entityId)]));
  const playerItems = await ctx.deps.table.batchGet([...new Set(claims.values())].map((p) => keys.globalPlayer(p)), { consistent: true });
  const players = new Map<string, GlobalPlayerRecord>(playerItems.map((item: Item) => [String(item.id), withoutKeys(item) as unknown as GlobalPlayerRecord]));
  // Email owners of the rows with no live claim (null: looked up, no owner).
  const emailOwners = new Map<string, string | null>();
  for (const i of firstIndex.values()) {
    const claimed = claims.get(refKey(rows[i].externalRef));
    if (claimed && players.has(claimed)) continue;
    const email = normalizeEmailAddress(rows[i].email);
    if (isClaimableEmail(email)) emailOwners.set(email, null);
  }
  const ownerItems = await ctx.deps.table.batchGet([...emailOwners.keys()].map((e) => keys.emailClaim(e)), { consistent: true });
  for (const item of ownerItems) {
    if (typeof item.playerId === 'string') emailOwners.set(String(item.PK).replace(/^EMAIL#/, ''), item.playerId);
  }
  const ownerOf = async (email: string): Promise<string | null> => (emailOwners.has(email) ? (emailOwners.get(email) ?? null) : playerIdByEmail(ctx, email));

  const runRow = async (row: Row, index: number): Promise<RowResult> => {
    const ref = row.externalRef;
    const base = { index, externalId: ref.externalId };
    if (firstIndex.get(refKey(ref)) !== index) return { ...base, status: 'failed', code: 'DUPLICATE_ROW', detail: 'The batch already has a row with this externalRef.' };
    const firstName = row.firstName.trim();
    const lastName = row.lastName.trim();
    if (!firstName || !lastName) return { ...base, status: 'failed', code: 'EMPTY_NAME', detail: 'firstName and lastName must not be blank.' };

    const claimedId = claims.get(refKey(ref));
    let player = claimedId ? players.get(claimedId) : undefined;
    // A claim whose player is gone is stale: the row is treated as unclaimed and the claim is taken over below.
    if (player?.identityStatus === 'merged' && player.mergedIntoPlayerId) {
      const survivor = await getGlobalPlayer(ctx, player.mergedIntoPlayerId);
      if (survivor && !dryRun) await repointClaim(ctx, orgId, ref, survivor.id);
      player = survivor ?? undefined;
    }
    if (player) {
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
    const ownerId = await ownerOf(email);
    if (dryRun) return ownerId ? { ...base, status: 'linked', playerId: ownerId } : { ...base, status: 'created' };
    // A stale claim (its player is gone) is taken over on the condition that it still names that player.
    const previous = claimedId ?? null;
    const found = await findOrCreateGlobalPlayer(
      ctx,
      { firstName, lastName, email, phone: row.phone, skillLevel: row.skillLevel },
      actorId,
      ownerId ? undefined : (tx, playerId) => addClaimPut(ctx, tx, orgId, { entityType: 'player', entityId: playerId }, ref, previous),
    );
    if (found.created) return { ...base, status: 'created', playerId: found.player.id };
    const decorate = await prepareClaims(ctx, orgId, { entityType: 'player', entityId: found.player.id }, [ref]);
    const tx = transaction(ctx.deps.table).conditionCheck(keys.globalPlayer(found.player.id), { condition: 'attribute_exists(PK)' });
    decorate(tx);
    await tx.commit();
    return { ...base, status: 'linked', playerId: found.player.id };
  };

  const results = await mapLimited(rows, UPSERT_CONCURRENCY, async (row, index): Promise<RowResult> => {
    try {
      return await runRow(row, index);
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      return { index, externalId: row.externalRef.externalId, status: 'failed', code: err.code, detail: err.detail ?? err.message };
    }
  });
  const result: Result = { dryRun, created: 0, linked: 0, updated: 0, unchanged: 0, failed: 0, results };
  for (const r of results) result[r.status] += 1;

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
