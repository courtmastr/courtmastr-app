// PATCH /tournaments/{tournamentId}/members/{userId}: role and owner changes (SEC-02, R12).
// - Organizers may move members between scorekeeper and checkin.
// - Anything that touches an organizer (promote to, demote from, owner flag) needs an owner, org:admin or
//   platform:admin, so a co-organizer cannot evict or out-rank the creator.
// - Nobody raises their own role or makes themselves an owner. Stepping down yourself is allowed.
// - The last organizer and the last owner cannot be demoted (409, enforced atomically by META counters).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import type { TournamentMemberRole } from '../../data/repositories';
import { body, callerUserId, json, nowIso } from '../../handler-support';
import { errors } from '../../http/problem';
import { cacheKeys } from '../../middleware/membership-cache';
import { memberToApi } from '../../serializers';
import { auditFor } from '../../views/audit';

const RANK: Record<TournamentMemberRole, number> = { checkin: 1, scorekeeper: 1, organizer: 2 };

export default defineHandler('updateTournamentMember', async (ctx) => {
  const callerId = callerUserId(ctx);
  const { tournamentId, userId: targetId } = ctx.request.pathParams;
  const input = body<Schema<'TournamentMemberUpdate'>>(ctx);
  const { memberships, tournaments, users } = ctx.deps.repos;

  const current = await memberships.getTournamentMember(tournamentId, targetId, { consistent: true });
  if (!current) throw errors.notFound('MEMBER_NOT_FOUND', 'This user is not a member of the tournament.');
  const role = input.role ?? current.role;
  // Demoting an organizer drops the owner flag; promoting does not grant it unless asked for.
  const isOwner = role === 'organizer' ? (input.isOwner ?? (current.role === 'organizer' ? current.isOwner : false)) : false;
  if (input.isOwner === true && role !== 'organizer') throw errors.unprocessable('OWNER_REQUIRES_ORGANIZER', 'Only an organizer can be an owner.');

  const self = targetId === callerId;
  const elevates = RANK[role] > RANK[current.role] || (isOwner && !current.isOwner);
  if (self && elevates) throw errors.forbidden('SELF_ELEVATION', 'You cannot raise your own role.');
  const touchesOrganizer = current.role === 'organizer' || role === 'organizer' || isOwner !== current.isOwner;
  if (touchesOrganizer && !(self && !elevates) && !(await ctx.authz.canManageOrganizers())) {
    throw errors.forbidden('OWNER_REQUIRED', 'Only an owner, an org admin or a platform admin can change organizers.');
  }

  const displayName = (await users.getUsers([targetId])).get(targetId)?.displayName;
  if (role === current.role && isOwner === current.isOwner) return json(200, memberToApi(current, displayName));

  const updated = await tournaments.changeMember(
    current,
    { role, isOwner },
    nowIso(ctx),
    auditFor(ctx, {
      tournamentId,
      actorId: callerId,
      action: 'tournament_member_update',
      entityId: targetId,
      description: `Changed ${displayName ?? targetId} from ${current.role}${current.isOwner ? ' (owner)' : ''} to ${role}${isOwner ? ' (owner)' : ''}`,
      metadata: { from: { role: current.role, isOwner: current.isOwner }, to: { role, isOwner } },
    }),
  );
  ctx.deps.membershipCache.invalidate(cacheKeys.tournamentMember(tournamentId, targetId));
  return json(200, memberToApi(updated, displayName));
});
