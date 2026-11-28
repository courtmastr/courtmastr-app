// Admin views of users: profile + contact + platform role from the identity directory (only `admin` matters, R3).
import type { Schema } from '@courtmastr/api-types';
import { PLATFORM_ADMIN_GROUP } from '../auth/principal';
import type { RequestContext } from '../context';
import type { UserProfile, UserRecord } from '../data/repositories';
import { errors } from '../http/problem';
import { userToApi } from '../serializers';

export const loadProfileOr404 = async (ctx: RequestContext, userId: string): Promise<UserProfile> => {
  const profile = await ctx.deps.repos.users.getProfile(userId, { consistent: true });
  if (!profile) throw errors.notFound('USER_NOT_FOUND', 'No user with this id.');
  return profile;
};

/** The user's Cognito sub; 409 when the profile was never linked to a sign-in (legacy data before first login). */
export const linkedSub = (user: UserRecord): string => {
  if (!user.cognitoSub) throw errors.conflict('IDENTITY_NOT_LINKED', 'This user has not signed in on the new platform yet.');
  return user.cognitoSub;
};

export const isAdminInDirectory = async (ctx: RequestContext, user: UserRecord): Promise<boolean> => {
  if (!user.cognitoSub) return false;
  if (ctx.principal.kind === 'user' && ctx.principal.sub === user.cognitoSub) return ctx.principal.isPlatformAdmin;
  return (await ctx.deps.identity.groupsOf(user.cognitoSub)).includes(PLATFORM_ADMIN_GROUP);
};

export const adminUserView = async (ctx: RequestContext, profile: UserProfile): Promise<Schema<'User'>> =>
  userToApi(profile, { isPlatformAdmin: await isAdminInDirectory(ctx, profile.user) });
