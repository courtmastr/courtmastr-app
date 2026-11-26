// PUT /users/{userId}/platform-role (platform:admin): the only way to change platform authority (SEC-01, R3).
// The single meaningful platform group is `admin`: role admin adds the user to it, role viewer removes them.
// Organizer, scorekeeper and player are not platform roles (they come from org and tournament memberships), so they
// are rejected. An admin cannot remove their own admin role. A demoted user's refresh tokens are revoked; access
// tokens they already hold keep the old groups claim until they expire (1 h). Audited in PLATFORM#LOG.
import type { Schema } from '@courtmastr/api-types';
import { PLATFORM_ADMIN_GROUP } from '../../auth/principal';
import { defineHandler } from '../../context';
import { platformAuditItem } from '../../data/repositories/tournaments';
import { body, callerUserId, json } from '../../handler-support';
import { errors } from '../../http/problem';
import { userToApi } from '../../serializers';
import { scopedAuditFor } from '../../views/audit';
import { isAdminInDirectory, linkedSub, loadProfileOr404 } from '../../views/users';

export default defineHandler('setUserPlatformRole', async (ctx) => {
  const callerId = callerUserId(ctx);
  const userId = ctx.request.pathParams.userId;
  const input = body<Schema<'PlatformRoleAssignment'>>(ctx);
  if (input.role !== 'admin' && input.role !== 'viewer') {
    throw errors.unprocessable('ROLE_NOT_ASSIGNABLE', 'Only admin and viewer are platform roles; organizer and staff access come from memberships.');
  }
  const makeAdmin = input.role === 'admin';
  if (userId === callerId && !makeAdmin) throw errors.forbidden('SELF_DEMOTION', 'You cannot remove your own admin role.');

  const profile = await loadProfileOr404(ctx, userId);
  const sub = linkedSub(profile.user);
  const wasAdmin = await isAdminInDirectory(ctx, profile.user);
  if (wasAdmin !== makeAdmin) {
    if (makeAdmin) await ctx.deps.identity.addToGroup(sub, PLATFORM_ADMIN_GROUP);
    else {
      await ctx.deps.identity.removeFromGroup(sub, PLATFORM_ADMIN_GROUP);
      await ctx.deps.identity.signOutEverywhere(sub);
    }
    await ctx.deps.table.put({
      Item: platformAuditItem(
        scopedAuditFor(ctx, {
          actorId: callerId,
          action: 'platform_role_change',
          entityType: 'user',
          entityId: userId,
          description: `${makeAdmin ? 'Granted' : 'Removed'} platform admin for ${profile.user.displayName}`,
          metadata: { from: wasAdmin ? 'admin' : 'viewer', to: input.role, ...(input.reason ? { reason: input.reason } : {}) },
        }),
      ),
    });
  }
  return json(200, userToApi(profile, { isPlatformAdmin: makeAdmin }));
});
