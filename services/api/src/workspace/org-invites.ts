// Pending org invites (spec 06 4.1). An org admin adds an email nobody has signed up with; the first sign-in with that
// verified email (GET /me or POST /me) turns the invite into a membership. The email claim is trusted only because the
// pre-token trigger adds it when Cognito reports email_verified (see the spec); no claim means no lookup.
import type { Schema } from '@courtmastr/api-types';
import { randomUUID } from 'node:crypto';
import type { RequestContext } from '../context';
import { gsiKeys, isClaimableEmail, keys } from '../data/keys';
import type { OrgMemberRole } from '../data/repositories';
import { orgMemberItem } from '../data/repositories/memberships';
import { orgAuditItem } from '../data/repositories/tournaments';
import type { Item } from '../data/table';
import { transaction, TransactionConflictError } from '../data/transaction';
import { errors } from '../http/problem';
import { cacheKeys } from '../middleware/membership-cache';
import { scopedAuditFor } from '../views/audit';
import { normalizeEmailAddress } from './common';

export const ORG_INVITE_TTL_SECONDS = 14 * 24 * 60 * 60;
/** Soft cap: checked before the write, so two concurrent invites at 49 can both land (at most a few over). */
export const ORG_INVITE_CAP = 50;

export interface OrgInvite {
  readonly inviteId: string;
  readonly orgId: string;
  readonly email: string;
  readonly role: OrgMemberRole;
  readonly addedBy: string;
  readonly addedByPlatformAdmin: boolean;
  readonly createdAt: string;
  /** Epoch seconds; also the table's TTL attribute. TTL deletes late, so this value is the check, never presence. */
  readonly expiresAt: number;
}

const toInvite = (item: Item): OrgInvite => ({
  inviteId: String(item.inviteId),
  orgId: String(item.orgId),
  email: String(item.email),
  role: item.role as OrgMemberRole,
  addedBy: String(item.addedBy),
  addedByPlatformAdmin: item.addedByPlatformAdmin === true,
  createdAt: String(item.createdAt),
  expiresAt: Number(item.expiresAt),
});

const nowSeconds = (ctx: RequestContext): number => Math.floor(ctx.now.getTime() / 1000);
const isLive = (ctx: RequestContext, invite: OrgInvite): boolean => invite.expiresAt > nowSeconds(ctx);

export const orgInviteToApi = (invite: OrgInvite): Schema<'OrgMemberInvite'> => ({
  id: invite.inviteId,
  email: invite.email,
  role: invite.role,
  status: 'pending',
  invitedAt: invite.createdAt,
  expiresAt: new Date(invite.expiresAt * 1000).toISOString(),
});

/** Every invite item of an org (live or expired but not yet swept), from GSI1. At most a few dozen. */
const listOrgInviteItems = async (ctx: RequestContext, orgId: string): Promise<OrgInvite[]> =>
  (
    await ctx.deps.table.queryAll({
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk',
      ExpressionAttributeValues: { ':pk': gsiKeys.orgInvitesPartition(orgId) },
    })
  ).map(toInvite);

export const listLiveOrgInvites = async (ctx: RequestContext, orgId: string): Promise<OrgInvite[]> =>
  (await listOrgInviteItems(ctx, orgId)).filter((i) => isLive(ctx, i)).sort((a, b) => a.email.localeCompare(b.email));

/** addOrgMember for an email with no signed-up user. Re-inviting the same email replaces the role and resets the expiry. */
export const createOrgInvite = async (
  ctx: RequestContext,
  input: { orgId: string; email: string; role: OrgMemberRole; callerId: string },
): Promise<OrgInvite> => {
  const email = normalizeEmailAddress(input.email);
  if (!isClaimableEmail(email)) throw errors.unprocessable('INVALID_EMAIL', 'This email cannot receive an invite.');
  const live = await listLiveOrgInvites(ctx, input.orgId);
  if (!live.some((i) => i.email === email) && live.length >= ORG_INVITE_CAP) {
    throw errors.conflict('TOO_MANY_PENDING_INVITES', `An org can hold at most ${ORG_INVITE_CAP} pending invites; remove some first.`);
  }
  const invite: OrgInvite = {
    inviteId: randomUUID(),
    orgId: input.orgId,
    email,
    role: input.role,
    addedBy: input.callerId,
    addedByPlatformAdmin: ctx.authz.grantedBy === 'platform:admin',
    createdAt: ctx.now.toISOString(),
    expiresAt: nowSeconds(ctx) + ORG_INVITE_TTL_SECONDS,
  };
  const audit = scopedAuditFor(ctx, {
    actorId: input.callerId,
    action: 'org_member_add', // metadata.pending marks an invite (the AuditAction enum stays closed)
    entityType: 'org_member',
    entityId: invite.inviteId,
    description: `Invited a new org ${input.role}`,
    metadata: { orgId: input.orgId, role: input.role, inviteId: invite.inviteId, pending: true },
  });
  await transaction(ctx.deps.table)
    .conditionCheck(keys.org(input.orgId), { condition: 'attribute_exists(PK)' }, () => errors.notFound('ORG_NOT_FOUND', 'Organization not found.'))
    .put({ ...keys.orgInvite(email, input.orgId), ...gsiKeys.orgInviteByOrg(input.orgId, email), type: 'OrgInvite', ...invite })
    .put(orgAuditItem(input.orgId, audit))
    .commit();
  return invite;
};

/** DELETE /orgs/{orgId}/member-invites/{inviteId}. */
export const removeOrgInvite = async (ctx: RequestContext, orgId: string, inviteId: string, callerId: string): Promise<void> => {
  const invite = (await listOrgInviteItems(ctx, orgId)).find((i) => i.inviteId === inviteId);
  if (!invite) throw errors.notFound('INVITE_NOT_FOUND', 'No pending invite with this id.');
  const audit = scopedAuditFor(ctx, {
    actorId: callerId,
    action: 'org_member_remove',
    entityType: 'org_member',
    entityId: inviteId,
    description: `Removed a pending org ${invite.role} invite`,
    metadata: { orgId, role: invite.role, inviteId, pending: true },
  });
  await transaction(ctx.deps.table)
    .delete(keys.orgInvite(invite.email, orgId), { condition: 'inviteId = :id', values: { ':id': inviteId } }, () =>
      errors.notFound('INVITE_NOT_FOUND', 'No pending invite with this id.'),
    )
    .put(orgAuditItem(orgId, audit))
    .commit();
};

/** Deletes an invite only if it is still the one that was read (a re-invite replaced it otherwise). */
const dropInvite = async (ctx: RequestContext, invite: OrgInvite, audit?: Parameters<typeof orgAuditItem>[1]): Promise<void> => {
  const tx = transaction(ctx.deps.table).delete(keys.orgInvite(invite.email, invite.orgId), {
    condition: 'inviteId = :id',
    values: { ':id': invite.inviteId },
  });
  if (audit) tx.put(orgAuditItem(invite.orgId, audit));
  await tx.commit();
};

const claimOne = async (ctx: RequestContext, invite: OrgInvite, userId: string): Promise<void> => {
  if (!isLive(ctx, invite)) return;
  const { memberships } = ctx.deps.repos;
  const inviterStillAdmin =
    invite.addedByPlatformAdmin || (await memberships.getOrgMember(invite.orgId, invite.addedBy, { consistent: true }))?.role === 'admin';
  if (!inviterStillAdmin) {
    // A removed or demoted admin cannot leave access behind.
    await dropInvite(
      ctx,
      invite,
      scopedAuditFor(ctx, {
        actorId: userId,
        action: 'org_member_remove',
        entityType: 'org_member',
        entityId: invite.inviteId,
        description: 'Pending invite dropped: the inviter is no longer an org admin',
        metadata: { orgId: invite.orgId, role: invite.role, inviteId: invite.inviteId, addedBy: invite.addedBy, pending: true },
      }),
    );
    return;
  }
  if (await memberships.getOrgMember(invite.orgId, userId, { consistent: true })) {
    // Already a member: the existing role stays.
    await dropInvite(ctx, invite);
    return;
  }
  const now = ctx.now.toISOString();
  const audit = scopedAuditFor(ctx, {
    actorId: userId,
    action: 'org_member_add',
    entityType: 'org_member',
    entityId: userId,
    description: `Joined the org as ${invite.role} from a pending invite`,
    metadata: { orgId: invite.orgId, role: invite.role, inviteId: invite.inviteId, addedBy: invite.addedBy, claimedBy: userId, fromInvite: true },
  });
  const tx = transaction(ctx.deps.table)
    .delete(keys.orgInvite(invite.email, invite.orgId), {
      condition: 'attribute_exists(PK) AND inviteId = :id AND expiresAt > :now',
      values: { ':id': invite.inviteId, ':now': nowSeconds(ctx) },
    })
    .put(orgMemberItem({ orgId: invite.orgId, userId, role: invite.role, addedBy: invite.addedBy, now }), { condition: 'attribute_not_exists(PK)' })
    // The profile must exist (getMe never writes a member row for a uid without one), like orgs.addMember.
    .conditionCheck(keys.user(userId), { condition: 'attribute_exists(PK)' });
  // The read above is advisory; the inviter's admin role is re-checked inside the transaction so a concurrent demotion wins.
  if (!invite.addedByPlatformAdmin) {
    tx.conditionCheck(keys.orgMember(invite.orgId, invite.addedBy), { condition: '#role = :admin', names: { '#role': 'role' }, values: { ':admin': 'admin' } });
  }
  if (invite.role === 'admin') tx.update(keys.org(invite.orgId), 'ADD adminCount :one', { condition: 'attribute_exists(PK)', values: { ':one': 1 } });
  else tx.conditionCheck(keys.org(invite.orgId), { condition: 'attribute_exists(PK)' });
  tx.put(orgAuditItem(invite.orgId, audit));
  await tx.commit();
  ctx.deps.membershipCache.invalidate(cacheKeys.orgMember(invite.orgId, userId));
};

/**
 * Called where autoLinkQuietly runs in getMe and createMyProfile. Never fails the request: a conflict (a concurrent
 * claim won, the invite changed) or an error is logged with the org id and invite id, never the email.
 */
export const claimOrgInvitesQuietly = async (ctx: RequestContext, userId: string, email: string | undefined): Promise<void> => {
  if (!email) return;
  const normalized = normalizeEmailAddress(email);
  if (!isClaimableEmail(normalized)) return;
  let invites: OrgInvite[];
  try {
    invites = (
      await ctx.deps.table.queryAll({
        KeyConditionExpression: 'PK = :pk',
        ExpressionAttributeValues: { ':pk': keys.orgInvitePartition(normalized) },
        ConsistentRead: true,
      })
    ).map(toInvite);
  } catch (err) {
    ctx.logger.warn('org invite lookup failed', { userId, error: err instanceof Error ? err.message : String(err) });
    return;
  }
  for (const invite of invites) {
    try {
      await claimOne(ctx, invite, userId);
    } catch (err) {
      const level = err instanceof TransactionConflictError ? 'info' : 'warn';
      ctx.logger[level]('org invite claim skipped', { orgId: invite.orgId, inviteId: invite.inviteId, error: err instanceof Error ? err.message : String(err) });
    }
  }
};
