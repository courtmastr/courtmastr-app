// PATCH /users/{userId} (platform:admin): activate, deactivate or rename. Deactivation also disables the directory
// user and revokes their refresh tokens; an admin cannot deactivate themselves. Audited in PLATFORM#LOG.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { platformAuditItem } from '../../data/repositories/tournaments';
import { body, callerUserId, json, nowIso } from '../../handler-support';
import { errors } from '../../http/problem';
import { scopedAuditFor } from '../../views/audit';
import { adminUserView, linkedSub, loadProfileOr404 } from '../../views/users';

export default defineHandler('updateUser', async (ctx) => {
  const callerId = callerUserId(ctx);
  const userId = ctx.request.pathParams.userId;
  const input = body<Schema<'UserAdminUpdate'>>(ctx);
  if (userId === callerId && input.isActive === false) throw errors.forbidden('SELF_DEACTIVATION', 'You cannot deactivate your own account.');
  const before = await loadProfileOr404(ctx, userId);

  if (input.isActive !== undefined && input.isActive !== before.user.isActive) {
    const sub = linkedSub(before.user);
    await ctx.deps.identity.setEnabled(sub, input.isActive);
    if (!input.isActive) await ctx.deps.identity.signOutEverywhere(sub);
  }
  await ctx.deps.repos.users.adminUpdate(userId, { isActive: input.isActive, displayName: input.displayName }, nowIso(ctx));
  await ctx.deps.table.put({
    Item: platformAuditItem(
      scopedAuditFor(ctx, {
        actorId: callerId,
        action: 'user_update',
        entityType: 'user',
        entityId: userId,
        description: `Updated user ${userId}`,
        metadata: { changes: input, before: { isActive: before.user.isActive, displayName: before.user.displayName } },
      }),
    ),
  });
  return json(200, await adminUserView(ctx, await loadProfileOr404(ctx, userId)));
});
