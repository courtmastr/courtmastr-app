// DELETE /tournaments/{tournamentId}/volunteer-access/{role}/sessions: bumps pinRevision without changing the PIN, so
// every session of the role fails verification at once (in this container immediately, elsewhere within the cache TTL).
import { defineHandler } from '../../context';
import type { VolunteerRole } from '../../data/repositories';
import { callerUserId, nowIso } from '../../handler-support';
import { auditFor } from '../../views/audit';

export default defineHandler('revokeVolunteerSessions', async (ctx) => {
  const callerId = callerUserId(ctx);
  const tournamentId = ctx.request.pathParams.tournamentId;
  const role = ctx.request.pathParams.role as VolunteerRole;
  const updated = await ctx.deps.repos.volunteer.revokeSessions(
    { tournamentId, role, actorId: callerId, now: nowIso(ctx) },
    auditFor(ctx, {
      tournamentId,
      actorId: callerId,
      action: 'volunteer_sessions_revoke',
      entityType: 'volunteer_access',
      entityId: role,
      description: `Revoked all ${role} volunteer sessions`,
      metadata: { role },
    }),
  );
  ctx.deps.volunteerSessions.invalidate(tournamentId, role);
  ctx.logger.info('volunteer sessions revoked', { tournamentId, role, pinRevision: updated.pinRevision });
  return { status: 204 };
});
