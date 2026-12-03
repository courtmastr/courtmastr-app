// DELETE /me: store-required account deletion (RamC 2026-12-03, "account only, keep results").
// Order: refuse when the caller holds a last role, then remove staff roles (audited per tournament / org), unlink the
// claimed player, erase the USER#u partition and the COGNITO#<sub> link, and delete the Cognito user last, so a
// failure part-way leaves a sign-in that can retry. Every step skips what is already gone. Tournament records stay:
// registrations, brackets and results keep the name the organizer entered.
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
    if (!meta) continue;
    if (m.isOwner && count(meta, 'ownerCount') <= 1) blockers.push({ kind: 'tournament', id: m.tournamentId, name: nameOf(meta, m.tournamentId), reason: 'last_owner' });
    else if (count(meta, 'organizerCount') <= 1) blockers.push({ kind: 'tournament', id: m.tournamentId, name: nameOf(meta, m.tournamentId), reason: 'last_organizer' });
  }
  for (const m of orgs.filter((o) => o.role === 'admin')) {
    const profile = await ctx.deps.table.get(keys.org(m.orgId), { consistent: true });
    if (profile && count(profile, 'adminCount') <= 1) blockers.push({ kind: 'org', id: m.orgId, name: nameOf(profile, m.orgId), reason: 'last_admin' });
  }
  return blockers;
};

const unlinkPlayer = async (ctx: RequestContext, userId: string, playerId: string): Promise<void> => {
  try {
    await ctx.deps.table.update({
      Key: keys.globalPlayer(playerId),
      UpdateExpression: 'REMOVE userId SET isVerified = :false, updatedAt = :now ADD ver :one',
      ConditionExpression: 'userId = :u',
      ExpressionAttributeValues: { ':u': userId, ':false': false, ':now': nowIso(ctx), ':one': 1 },
    });
  } catch (err) {
    if (!isConditionalCheckFailed(err)) throw err; // already unlinked, or held by someone else after a merge
  }
};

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
  const userId = principal.userId ?? (await ctx.deps.repos.users.userIdForSub(principal.sub));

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

    for (const membership of tournaments) {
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

  await ctx.deps.table.delete({ Key: keys.cognitoLink(principal.sub) });
  ctx.deps.membershipCache.invalidate(cacheKeys.userIdForSub(principal.sub));
  await ctx.deps.identity.deleteBySub(principal.sub);
  return json(204, undefined);
});
