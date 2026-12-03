// DELETE /me: store-required account deletion (RamC 2026-12-03, "account only, keep results").
// Order: refuse when the caller holds a last role; write the tombstones (COGNITO#<sub> loses its userId, DELETED#<u>
// appears) so a still-valid token or a Migrate User sign-in cannot rebuild the profile; remove staff roles (audited
// per tournament / org); unlink the claimed player and erase its contact and email claim; erase the USER#u partition;
// delete the Cognito user last, so a failure part-way leaves a sign-in that can retry. Every step skips what is
// already gone. Tournament records stay: registrations, brackets and results keep the name the organizer entered.
import { defineHandler, type RequestContext } from '../../context';
import { keys } from '../../data/keys';
import { isConditionalCheckFailed } from '../../data/table';
import type { Schema } from '@courtmastr/api-types';
import { body, json, nowIso, userPrincipal } from '../../handler-support';
import { ApiError, errors } from '../../http/problem';
import { cacheKeys } from '../../middleware/membership-cache';
import { auditFor, scopedAuditFor } from '../../views/audit';
import type { OrgMembership, TournamentMembership } from '../../data/repositories/memberships';

/** A role the caller must hand over before the account can go. */
export interface DeletionBlocker {
  readonly kind: 'tournament' | 'org';
  readonly id: string;
  readonly name: string;
  readonly reason: 'last_owner' | 'last_organizer' | 'last_admin';
}

const count = (item: Record<string, unknown> | undefined, field: string): number => (typeof item?.[field] === 'number' ? (item[field] as number) : 0);
const nameOf = (item: Record<string, unknown> | undefined, fallback: string): string => (typeof item?.name === 'string' ? item.name : fallback);

/** The tournaments and orgs that would lose their last owner, organizer or admin. */
export const findBlockers = async (
  ctx: Pick<RequestContext, 'deps'>,
  tournaments: readonly TournamentMembership[],
  orgs: readonly OrgMembership[],
): Promise<DeletionBlocker[]> => {
  const blockers: DeletionBlocker[] = [];
  for (const m of tournaments.filter((t) => t.role === 'organizer')) {
    const meta = await ctx.deps.table.get(keys.tournament(m.tournamentId), { consistent: true });
    if (!meta) continue; // an orphan membership: removed directly below
    if (m.isOwner && count(meta, 'ownerCount') <= 1) blockers.push({ kind: 'tournament', id: m.tournamentId, name: nameOf(meta, m.tournamentId), reason: 'last_owner' });
    else if (count(meta, 'organizerCount') <= 1) blockers.push({ kind: 'tournament', id: m.tournamentId, name: nameOf(meta, m.tournamentId), reason: 'last_organizer' });
  }
  for (const m of orgs.filter((o) => o.role === 'admin')) {
    const profile = await ctx.deps.table.get(keys.org(m.orgId), { consistent: true });
    if (profile && count(profile, 'adminCount') <= 1) blockers.push({ kind: 'org', id: m.orgId, name: nameOf(profile, m.orgId), reason: 'last_admin' });
  }
  return blockers;
};

/**
 * Unlinks the claimed global player and erases its contact (email, phone) and EMAIL# claim: the account's email goes
 * with the account. The player's name and stats stay for the tournaments that used it.
 */
const unlinkPlayer = async (ctx: RequestContext, userId: string, playerId: string): Promise<void> => {
  const player = await ctx.deps.table.get(keys.globalPlayer(playerId), { consistent: true });
  if (!player || player.userId !== userId) return; // already unlinked, or held by someone else after a merge
  try {
    await ctx.deps.table.update({
      Key: keys.globalPlayer(playerId),
      UpdateExpression: 'REMOVE userId, emailClaim SET isVerified = :false, updatedAt = :now ADD ver :one',
      ConditionExpression: 'userId = :u',
      ExpressionAttributeValues: { ':u': userId, ':false': false, ':now': nowIso(ctx), ':one': 1 },
    });
  } catch (err) {
    if (!isConditionalCheckFailed(err)) throw err;
    return;
  }
  await ctx.deps.table.delete({ Key: keys.globalPlayerContact(playerId) });
  if (typeof player.emailClaim === 'string') {
    try {
      await ctx.deps.table.delete({ Key: keys.emailClaim(player.emailClaim), ConditionExpression: 'playerId = :p', ExpressionAttributeValues: { ':p': playerId } });
    } catch (err) {
      if (!isConditionalCheckFailed(err)) throw err;
    }
  }
};

const removeMemberships = async (ctx: RequestContext, userId: string, tournaments: readonly TournamentMembership[], orgs: readonly OrgMembership[]): Promise<void> => {
  for (const membership of tournaments) {
    if (!(await ctx.deps.table.get(keys.tournament(membership.tournamentId)))) {
      await ctx.deps.table.delete({ Key: keys.tournamentMember(membership.tournamentId, userId) });
      continue;
    }
    await ctx.deps.repos.tournaments.removeMember(
      membership,
      auditFor(ctx, {
        tournamentId: membership.tournamentId,
        actorId: userId,
        action: 'tournament_member_leave',
        entityId: userId,
        description: `Left the tournament (${membership.role}): account deleted`,
        metadata: { role: membership.role, isOwner: membership.isOwner, at: nowIso(ctx), reason: 'account_deleted' },
      }),
    );
    ctx.deps.membershipCache.invalidate(cacheKeys.tournamentMember(membership.tournamentId, userId));
  }
  for (const membership of orgs) {
    if (!(await ctx.deps.table.get(keys.org(membership.orgId)))) {
      await ctx.deps.table.delete({ Key: keys.orgMember(membership.orgId, userId) });
      continue;
    }
    await ctx.deps.repos.orgs.removeMember(
      membership,
      scopedAuditFor(ctx, {
        actorId: userId,
        action: 'org_member_leave',
        entityType: 'org_member',
        entityId: userId,
        description: `Left the org (${membership.role}): account deleted`,
        metadata: { orgId: membership.orgId, role: membership.role, reason: 'account_deleted' },
      }),
    );
    ctx.deps.membershipCache.invalidate(cacheKeys.orgMember(membership.orgId, userId));
  }
};

/** How long the COGNITO#<sub> tombstone outlives the deletion: well past the 1 h access token lifetime. */
const LINK_TOMBSTONE_DAYS = 7;

/** Drops `userId` from a roster entry the account was linked to; the entry and its results stay. */
const unlinkRosterEntry = async (ctx: RequestContext, userId: string, tournamentId: string, playerId: string): Promise<void> => {
  try {
    await ctx.deps.table.update({
      Key: keys.player(tournamentId, playerId),
      UpdateExpression: 'REMOVE userId',
      ConditionExpression: 'userId = :u',
      ExpressionAttributeValues: { ':u': userId },
    });
  } catch (err) {
    if (!isConditionalCheckFailed(err)) throw err;
  }
};

export default defineHandler('deleteMyAccount', async (ctx) => {
  const principal = userPrincipal(ctx);
  if (body<Schema<'AccountDeletionRequest'>>(ctx).confirm !== 'DELETE') {
    throw errors.unprocessable('CONFIRMATION_REQUIRED', 'Type DELETE to confirm deleting your account.');
  }
  if (principal.isPlatformAdmin) {
    throw errors.conflict('PLATFORM_ADMIN', 'A platform admin cannot delete their own account. Ask another platform admin to remove the admin role first.');
  }
  // A retry after a part-way failure finds the tombstone, which remembers the user id.
  const link = await ctx.deps.table.get(keys.cognitoLink(principal.sub), { consistent: true });
  const linkedUserId = typeof link?.userId === 'string' ? link.userId : typeof link?.deletedUserId === 'string' ? link.deletedUserId : null;
  const userId = principal.userId ?? linkedUserId;

  if (userId) {
    const [tournaments, orgs] = await Promise.all([
      ctx.deps.repos.memberships.tournamentsOfUser(userId),
      ctx.deps.repos.memberships.orgsOfUser(userId),
    ]);
    const blockers = await findBlockers(ctx, tournaments, orgs);
    if (blockers.length > 0) {
      throw new ApiError(409, 'ACCOUNT_HOLDS_LAST_ROLE', {
        detail: `Hand over ${blockers.map((b) => b.name).join(', ')} to another ${blockers.some((b) => b.kind === 'org') ? 'admin or organizer' : 'organizer'} first.`,
        extensions: { blockers },
      });
    }
  }

  const now = nowIso(ctx);
  await ctx.deps.table.put({
    Item: {
      ...keys.cognitoLink(principal.sub),
      type: 'CognitoLink',
      sub: principal.sub,
      deletedAt: now,
      ...(userId ? { deletedUserId: userId } : {}),
      expiresAt: Math.floor(ctx.now.getTime() / 1000) + LINK_TOMBSTONE_DAYS * 86_400,
    },
  });
  ctx.deps.membershipCache.invalidate(cacheKeys.userIdForSub(principal.sub));

  if (userId) {
    await ctx.deps.table.put({ Item: { ...keys.deletedUser(userId), type: 'DeletedUser', userId, deletedAt: now } });
    await removeMemberships(
      ctx,
      userId,
      await ctx.deps.repos.memberships.tournamentsOfUser(userId),
      await ctx.deps.repos.memberships.orgsOfUser(userId),
    );

    const playerId = await ctx.deps.repos.users.linkedPlayerId(userId);
    if (playerId) await unlinkPlayer(ctx, userId, playerId);

    // Profile, contact, player link, devices (the push consumer drops the SNS endpoints on REMOVE), notifications
    // and preferences all live in USER#u.
    const items = await ctx.deps.table.queryAll({
      KeyConditionExpression: 'PK = :pk',
      ExpressionAttributeValues: { ':pk': keys.userPartition(userId) },
    });
    for (const item of items) {
      if (item.type === 'UserTournamentPlayer' && typeof item.tournamentId === 'string' && typeof item.playerId === 'string') {
        await unlinkRosterEntry(ctx, userId, item.tournamentId, item.playerId);
      }
    }
    if (items.length > 0) await ctx.deps.table.batchWrite(items.map((item) => ({ delete: { PK: item.PK as string, SK: item.SK as string } })));
  }

  await ctx.deps.identity.deleteBySub(principal.sub);
  return json(204, undefined);
});
