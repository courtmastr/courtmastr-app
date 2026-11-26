// POST /tournaments/{tournamentId}/members: the only way to grant tournament access (SEC-02).
// Organizers may add scorekeeper and checkin members; adding an organizer needs an owner, org:admin or
// platform:admin. Nobody can add (and so elevate) themselves. Audited in the same transaction.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { toTournamentMembership, tournamentMemberItem } from '../../data/repositories/memberships';
import { body, callerUserId, json, nowIso, withIdempotency } from '../../handler-support';
import { errors } from '../../http/problem';
import { cacheKeys } from '../../middleware/membership-cache';
import { memberToApi } from '../../serializers';
import { auditFor } from '../../views/audit';

export default defineHandler('addTournamentMember', async (ctx) => {
  const callerId = callerUserId(ctx);
  const tournamentId = ctx.request.pathParams.tournamentId;
  const input = body<Schema<'TournamentMemberAdd'>>(ctx);
  if (!input.userId) {
    // Email lookup needs the Cognito user directory (E3: ListUsers by email); not available in this runtime yet.
    throw errors.unprocessable('EMAIL_LOOKUP_UNAVAILABLE', 'Adding members by email is not available yet; pass userId.');
  }
  const targetId = input.userId;
  if (targetId === callerId) throw errors.forbidden('SELF_ELEVATION', 'You cannot add yourself or change your own role.');
  if (input.role === 'organizer' && !(await ctx.authz.canManageOrganizers())) {
    throw errors.forbidden('OWNER_REQUIRED', 'Only an owner, an org admin or a platform admin can add organizers.');
  }
  const target = (await ctx.deps.repos.users.getUsers([targetId])).get(targetId);
  if (!target) throw errors.notFound('USER_NOT_FOUND', 'No user with this id.');

  const now = nowIso(ctx);
  const member = { tournamentId, userId: targetId, role: input.role, addedBy: callerId, now };
  const response = json(201, memberToApi(toTournamentMembership(tournamentMemberItem({ ...member, isOwner: false })), target.displayName));
  await ctx.deps.repos.tournaments.addMember(
    member,
    auditFor(ctx, {
      tournamentId,
      actorId: callerId,
      action: 'tournament_member_add',
      entityId: targetId,
      description: `Added ${target.displayName} as ${input.role}`,
      metadata: { role: input.role },
    }),
    withIdempotency(ctx, response),
  );
  ctx.deps.membershipCache.invalidate(cacheKeys.tournamentMember(tournamentId, targetId));
  return response;
});
