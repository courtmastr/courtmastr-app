// POST /orgs/{orgId}/players/upserts (INT-05): a facility's member sync. Each row is keyed by its externalRef. The
// ExternalRefClaim of entity type `player` in this org (INT-03) is the org's member record: it names the global player
// and keeps the facility's view of the member (names, skill), which only this org can see.
//   - Players are global, so a sync never changes a player another org or the player owns: the global names follow
//     the sync only for a player this org's sync created (sourceOrgId) who has not claimed a login (ARCH-01).
//   - No claim: the player holding the email claim is linked silently, unless another member of the same system in
//     this org already names that player (family accounts share an email, ARCH-05); otherwise, or with no email, the
//     member gets a player of its own. Either way the row reports `created` (the member record), so a key cannot
//     learn whether an email is known elsewhere.
//   - dryRun reads only this org's claims: it never looks emails up and returns no player IDs.
// Reads are batched up front, a new player and its claim are one transaction, and rows run with bounded concurrency.
// Rows are independent (duplicate refs are refused before any write); one row's failure never stops the batch.
// No contact data is ever returned.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { isClaimableEmail, keys } from '../../data/keys';
import type { Item } from '../../data/table';
import { transaction, type Transaction } from '../../data/transaction';
import { body, callerActorId, json } from '../../handler-support';
import { ApiError } from '../../http/problem';
import { normalizeEmailAddress, orgAudit, withoutKeys } from '../../workspace/common';
import { addClaimPut, RecordRefTaken } from '../../workspace/external-refs';
import { claimableEmail, createUnclaimedGlobalPlayer, findOrCreateGlobalPlayer, getGlobalPlayer, playerIdByEmail, profileItem, type GlobalPlayerRecord } from '../../workspace/global-players';

type Row = Schema<'OrgPlayerUpsertRow'>;
type RowResult = Schema<'OrgPlayerUpsertRowResult'>;
type Result = Schema<'OrgPlayerUpsertResult'>;

/** Rows written at once. Each row is one or two small transactions. */
export const UPSERT_CONCURRENCY = 10;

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

/** A member record: the claim's org-private copy of the facility's names and skill. */
interface MemberClaim {
  readonly entityId: string;
  readonly firstName?: string;
  readonly lastName?: string;
  readonly skillLevel?: number;
}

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
  const claims = new Map<string, MemberClaim>(
    claimItems.map((item) => [
      `${String(item.system)}#${String(item.externalId)}`,
      {
        entityId: String(item.entityId),
        ...(typeof item.firstName === 'string' ? { firstName: item.firstName } : {}),
        ...(typeof item.lastName === 'string' ? { lastName: item.lastName } : {}),
        ...(typeof item.skillLevel === 'number' ? { skillLevel: item.skillLevel } : {}),
      },
    ]),
  );
  const playerItems = await ctx.deps.table.batchGet([...new Set([...claims.values()].map((c) => c.entityId))].map((p) => keys.globalPlayer(p)), { consistent: true });
  const players = new Map<string, GlobalPlayerRecord>(playerItems.map((item: Item) => [String(item.id), withoutKeys(item) as unknown as GlobalPlayerRecord]));
  // Live runs only: email owners of the rows with no live claim (null: looked up, no owner).
  const emailOwners = new Map<string, string | null>();
  if (!dryRun) {
    for (const i of firstIndex.values()) {
      const claimed = claims.get(refKey(rows[i].externalRef));
      if (claimed && players.has(claimed.entityId)) continue;
      const raw = rows[i].email;
      if (raw === undefined) continue;
      const email = normalizeEmailAddress(raw);
      if (isClaimableEmail(email)) emailOwners.set(email, null);
    }
    const ownerItems = await ctx.deps.table.batchGet([...emailOwners.keys()].map((e) => keys.emailClaim(e)), { consistent: true });
    for (const item of ownerItems) {
      if (typeof item.playerId === 'string') emailOwners.set(String(item.PK).replace(/^EMAIL#/, ''), item.playerId);
    }
  }
  const ownerOf = async (email: string): Promise<string | null> => (emailOwners.has(email) ? (emailOwners.get(email) ?? null) : playerIdByEmail(ctx, email));
  // The external ID each email owner already has in each system of this batch (a second member never links to it).
  const ownerRefs = new Map<string, string>();
  const ownerRefKeys = new Map<string, { playerId: string; system: string }>();
  for (const i of firstIndex.values()) {
    const raw = rows[i].email;
    const owner = raw === undefined ? null : (emailOwners.get(normalizeEmailAddress(raw)) ?? null);
    if (owner) ownerRefKeys.set(`${owner}#${rows[i].externalRef.system}`, { playerId: owner, system: rows[i].externalRef.system });
  }
  const reverseItems = await ctx.deps.table.batchGet([...ownerRefKeys.values()].map((k) => keys.externalRefReverse(orgId, 'player', k.playerId, k.system)), { consistent: true });
  for (const item of reverseItems) ownerRefs.set(`${String(item.entityId)}#${String(item.system)}`, String(item.externalId));

  const runRow = async (row: Row, index: number): Promise<RowResult> => {
    const ref = row.externalRef;
    const base = { index, externalId: ref.externalId };
    if (firstIndex.get(refKey(ref)) !== index) return { ...base, status: 'failed', code: 'DUPLICATE_ROW', detail: 'The batch already has a row with this externalRef.' };
    const firstName = row.firstName.trim();
    const lastName = row.lastName.trim();
    if (!firstName || !lastName) return { ...base, status: 'failed', code: 'EMPTY_NAME', detail: 'firstName and lastName must not be blank.' };

    const claim = claims.get(refKey(ref));
    let player = claim ? players.get(claim.entityId) : undefined;
    // A merged player is followed to its survivor; the claim is repointed by the member put below.
    if (player?.identityStatus === 'merged' && player.mergedIntoPlayerId) player = (await getGlobalPlayer(ctx, player.mergedIntoPlayerId)) ?? undefined;

    if (claim && player) {
      const skillLevel = row.skillLevel ?? claim.skillLevel;
      const member: Item = { firstName, lastName, ...(skillLevel !== undefined ? { skillLevel } : {}) };
      const same = claim.entityId === player.id && claim.firstName === firstName && claim.lastName === lastName && claim.skillLevel === skillLevel;
      if (same) return { ...base, status: 'unchanged', ...(dryRun ? {} : { playerId: player.id }) };
      if (dryRun) return { ...base, status: 'updated' };
      const tx = transaction(ctx.deps.table);
      addClaimPut(ctx, tx, orgId, { entityType: 'player', entityId: player.id }, ref, claim.entityId, member);
      // The global record follows only for a player this org's sync created and nobody has claimed.
      const owned = player.sourceOrgId === orgId && !player.userId;
      const globalSkill = row.skillLevel ?? player.skillLevel ?? undefined;
      if (owned && (player.firstName !== firstName || player.lastName !== lastName || (player.skillLevel ?? undefined) !== globalSkill)) {
        const next: GlobalPlayerRecord = { ...player, firstName, lastName, ...(globalSkill !== undefined ? { skillLevel: globalSkill } : {}), ver: player.ver + 1, updatedAt: ctx.now.toISOString() };
        tx.put(profileItem(next), { condition: '#ver = :ver', names: { '#ver': 'ver' }, values: { ':ver': player.ver } });
      }
      await tx.commit();
      return { ...base, status: 'updated', playerId: player.id };
    }

    const email = row.email === undefined ? undefined : claimableEmail(row.email);
    if (dryRun) return { ...base, status: 'created' };
    const member: Item = { firstName, lastName, ...(row.skillLevel !== undefined ? { skillLevel: row.skillLevel } : {}) };
    // A stale claim (its player is gone) is taken over on the condition that it still names that player.
    const previous = claim?.entityId ?? null;
    const target = (playerId: string) => ({ entityType: 'player' as const, entityId: playerId });
    const claimFor = (playerId: string, mode: 'problem' | 'throw-class' = 'problem') => (tx: Transaction) => addClaimPut(ctx, tx, orgId, target(playerId), ref, previous, member, mode);
    const ownPlayer = async (): Promise<RowResult> => {
      const created = await createUnclaimedGlobalPlayer(
        ctx,
        { firstName, lastName, ...(email ? { email } : {}), phone: row.phone, skillLevel: row.skillLevel, sourceOrgId: orgId },
        actorId,
        (tx, playerId) => claimFor(playerId)(tx),
      );
      return { ...base, status: 'created', playerId: created.id };
    };
    if (!email) return ownPlayer();

    const ownerId = await ownerOf(email);
    const ownerRef = ownerId ? ownerRefs.get(`${ownerId}#${ref.system}`) : undefined;
    if (ownerId && ownerRef !== undefined && ownerRef !== ref.externalId) return ownPlayer();
    const found = await findOrCreateGlobalPlayer(
      ctx,
      { firstName, lastName, email, phone: row.phone, skillLevel: row.skillLevel, sourceOrgId: orgId },
      actorId,
      ownerId ? undefined : (tx, playerId) => claimFor(playerId)(tx),
    );
    if (found.created) return { ...base, status: 'created', playerId: found.player.id };
    // Linked silently to the player holding the email: the claim is the only write. If another member of this system
    // won that player meanwhile (two family members in one batch), this member gets a player of its own.
    try {
      const tx = transaction(ctx.deps.table).conditionCheck(keys.globalPlayer(found.player.id), { condition: 'attribute_exists(PK)' });
      claimFor(found.player.id, 'throw-class')(tx);
      await tx.commit();
    } catch (err) {
      if (err instanceof RecordRefTaken) return ownPlayer();
      throw err;
    }
    return { ...base, status: 'created', playerId: found.player.id };
  };

  const results = await mapLimited(rows, UPSERT_CONCURRENCY, async (row, index): Promise<RowResult> => {
    try {
      return await runRow(row, index);
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      return { index, externalId: row.externalRef.externalId, status: 'failed', code: err.code, detail: err.detail ?? err.message };
    }
  });
  const result: Result = { dryRun, created: 0, updated: 0, unchanged: 0, failed: 0, results };
  for (const r of results) result[r.status] += 1;

  if (!dryRun) {
    await transaction(ctx.deps.table)
      .put(
        orgAudit(ctx, orgId, {
          action: 'org_player_upsert',
          entityType: 'organization',
          entityId: orgId,
          description: `Player sync: ${result.created} created, ${result.updated} updated, ${result.failed} failed`,
          metadata: { created: result.created, updated: result.updated, unchanged: result.unchanged, failed: result.failed },
        }),
      )
      .commit();
  }
  return json(200, result);
});
