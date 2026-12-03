// POST /me: first-login profile creation. The body schema has no `role` (SEC-01); email comes from the verified
// token, never from the body. New users get no Cognito group and no memberships.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body, json, nowIso, userPrincipal } from '../../handler-support';
import { errors } from '../../http/problem';
import { cacheKeys } from '../../middleware/membership-cache';
import { loadMe } from '../../views/me';
import { claimOrgInvitesQuietly } from '../../workspace/org-invites';
import { autoLinkQuietly } from '../../workspace/player-links';

export default defineHandler('createMyProfile', async (ctx) => {
  const principal = userPrincipal(ctx);
  const input = body<Schema<'UserProfileCreate'>>(ctx);
  const { users } = ctx.deps.repos;
  // DELETE /me left tombstones: a still-valid token or a Migrate User sign-in must not rebuild the account.
  if (await users.isDeleted(principal.sub, principal.userId ?? null)) {
    throw errors.forbidden('ACCOUNT_DELETED', 'This account was deleted. Sign up again to start a new one.');
  }

  if (principal.userId && (await users.exists(principal.userId))) {
    // Migrated users arrive with custom:uid and no link yet: link the sign-in lazily (409 if linked elsewhere).
    await users.ensureLink(principal.sub, principal.userId, nowIso(ctx));
    ctx.deps.membershipCache.invalidate(cacheKeys.userIdForSub(principal.sub));
    await autoLinkQuietly(ctx, principal.userId, principal.email);
    await claimOrgInvitesQuietly(ctx, principal.userId, principal.email);
    return json(200, await loadMe(ctx, principal, principal.userId));
  }
  if (!principal.email) throw errors.unprocessable('EMAIL_CLAIM_MISSING', 'The access token carries no verified email.');

  const userId = principal.userId ?? ctx.deps.ids.next();
  await users.createProfile({
    sub: principal.sub,
    userId,
    email: principal.email,
    displayName: input.displayName,
    phone: input.phone,
    photoUrl: input.photoUrl,
    now: nowIso(ctx),
  });
  ctx.deps.membershipCache.invalidate(cacheKeys.userIdForSub(principal.sub));
  // PD-2: roster entries the organizer made with this verified email link at first sign-in.
  await autoLinkQuietly(ctx, userId, principal.email);
  // Spec 06 4.1: pending org invites for this verified email become memberships.
  await claimOrgInvitesQuietly(ctx, userId, principal.email);
  return json(201, await loadMe(ctx, { ...principal, userId }, userId));
});
