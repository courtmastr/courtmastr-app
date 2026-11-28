// Resolves the target of an add-member command (TournamentMemberAdd / OrgMemberAdd: exactly one of userId or email).
// Email lookup goes through the identity directory (Cognito ListUsers by email in AWS) and then the COGNITO#<sub>
// link, so only users who have signed in and created a profile can be added.
import type { RequestContext } from '../context';
import type { UserRecord } from '../data/repositories';
import { IdentityDirectoryUnavailable } from '../identity/directory';
import { errors } from '../http/problem';

export const resolveMemberTarget = async (ctx: RequestContext, input: { userId?: string; email?: string }): Promise<UserRecord> => {
  const { users } = ctx.deps.repos;
  let userId = input.userId;
  if (!userId) {
    if (!input.email) throw errors.unprocessable('USER_OR_EMAIL_REQUIRED', 'Pass exactly one of userId or email.');
    let matches;
    try {
      // Only a verified address identifies a person: Cognito lets a user type any email into their own account (A-01).
      matches = (await ctx.deps.identity.findByEmail(input.email)).filter((u) => u.enabled && u.emailVerified);
    } catch (err) {
      if (err instanceof IdentityDirectoryUnavailable) {
        throw errors.unprocessable('EMAIL_LOOKUP_UNAVAILABLE', 'Adding members by email is not available in this deployment yet; pass userId.');
      }
      throw err;
    }
    if (matches.length > 1) throw errors.conflict('EMAIL_AMBIGUOUS', 'More than one account uses this email; add the member by userId.');
    const match = matches[0];
    if (!match) throw errors.notFound('USER_NOT_FOUND', 'No signed-up user has this email.');
    // Migrated users carry their legacy id as custom:uid before the lazy link is written.
    userId = (await users.userIdForSub(match.sub)) ?? match.uid;
    if (!userId) throw errors.notFound('USER_NOT_FOUND', 'This user has not finished signing up yet.');
  }
  const target = (await users.getUsers([userId])).get(userId);
  if (!target) throw errors.notFound('USER_NOT_FOUND', 'No user with this id.');
  return target;
};
