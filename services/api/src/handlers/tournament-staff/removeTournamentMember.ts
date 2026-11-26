// DELETE /tournaments/{tournamentId}/members/{userId}. Organizers may remove scorekeeper and checkin members;
// removing an organizer needs an owner, org:admin or platform:admin, except that anyone may leave (self).
// The last organizer and the last owner cannot be removed (409, enforced atomically by META counters).
import { defineHandler } from '../../context';
import { callerUserId, nowIso } from '../../handler-support';
import { errors } from '../../http/problem';
import { cacheKeys } from '../../middleware/membership-cache';
import { auditFor } from '../../views/audit';

export default defineHandler('removeTournamentMember', async (ctx) => {
  const callerId = callerUserId(ctx);
  const { tournamentId, userId: targetId } = ctx.request.pathParams;
  const membership = await ctx.deps.repos.memberships.getTournamentMember(tournamentId, targetId, { consistent: true });
  if (!membership) throw errors.notFound('MEMBER_NOT_FOUND', 'This user is not a member of the tournament.');

  const leaving = targetId === callerId;
  if (membership.role === 'organizer' && !leaving && !(await ctx.authz.canManageOrganizers())) {
    throw errors.forbidden('OWNER_REQUIRED', 'Only an owner, an org admin or a platform admin can remove organizers.');
  }
  await ctx.deps.repos.tournaments.removeMember(
    membership,
    auditFor(ctx, {
      tournamentId,
      actorId: callerId,
      action: leaving ? 'tournament_member_leave' : 'tournament_member_remove',
      entityId: targetId,
      description: leaving ? `Left the tournament (${membership.role})` : `Removed ${membership.role} ${targetId}`,
      metadata: { role: membership.role, isOwner: membership.isOwner, at: nowIso(ctx) },
    }),
  );
  ctx.deps.membershipCache.invalidate(cacheKeys.tournamentMember(tournamentId, targetId));
  return { status: 204 };
});
