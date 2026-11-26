// PATCH /me: allow-listed profile fields only. `role` is not in UserProfileUpdate, so it is rejected by validation
// (400 unknown field) before this runs (SEC-01).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body, json, nowIso, userPrincipal } from '../../handler-support';
import { errors } from '../../http/problem';
import { userToApi } from '../../serializers';

export default defineHandler('updateMyProfile', async (ctx) => {
  const principal = userPrincipal(ctx);
  if (!principal.userId) throw errors.notFound('PROFILE_NOT_CREATED', 'Create the profile with POST /me first.');
  const userId = principal.userId;
  const input = body<Schema<'UserProfileUpdate'>>(ctx);
  const { users, memberships } = ctx.deps.repos;

  if (typeof input.activeOrgId === 'string' && !(await memberships.getOrgMember(input.activeOrgId, userId))) {
    throw errors.unprocessable('NOT_ORG_MEMBER', 'activeOrgId must be an org you are a member of.');
  }
  await users.updateProfile(
    userId,
    { displayName: input.displayName, photoUrl: input.photoUrl, activeOrgId: input.activeOrgId, phone: input.phone },
    nowIso(ctx),
  );
  const profile = await users.getProfile(userId, { consistent: true });
  if (!profile) throw errors.notFound('PROFILE_NOT_CREATED', 'Create the profile with POST /me first.');
  return json(200, userToApi(profile, principal));
});
