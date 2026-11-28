// Handler-side permission checks for operations whose authz term is broad (`authenticated`) and whose real scope
// depends on the body (createUpload purposes, findOrCreatePlayer, PII reads): the middleware admits, these narrow.
import type { RequestContext } from '../context';
import type { TournamentRecord } from '../data/repositories/tournaments';

const userIdOf = (ctx: RequestContext): string | null => (ctx.principal.kind === 'user' ? ctx.principal.userId : null);

export const isPlatformAdmin = (ctx: RequestContext): boolean => ctx.principal.kind === 'user' && ctx.principal.isPlatformAdmin;

/** The caller's role in `orgId`, or null. */
export const orgRole = async (ctx: RequestContext, orgId: string | undefined | null): Promise<'admin' | 'organizer' | null> => {
  const userId = userIdOf(ctx);
  if (!userId || !orgId) return null;
  return (
    (
      await ctx.deps.repos.memberships.getOrgMember(orgId, userId, {
        consistent: true,
      })
    )?.role ?? null
  );
};

export const isOrgAdmin = async (ctx: RequestContext, orgId: string | undefined | null): Promise<boolean> =>
  isPlatformAdmin(ctx) || (await orgRole(ctx, orgId)) === 'admin';

/** Platform admin, the tournament's org admin, or a tournament organizer. */
export const canManageTournament = async (ctx: RequestContext, tournament: TournamentRecord): Promise<boolean> => {
  if (isPlatformAdmin(ctx)) return true;
  const userId = userIdOf(ctx);
  if (!userId) return false;
  if ((await orgRole(ctx, tournament.orgId)) === 'admin') return true;
  return (await ctx.deps.repos.memberships.getTournamentMember(tournament.id, userId, { consistent: true }))?.role === 'organizer';
};

/** Any org membership of the caller (searchPlayers and other "member of any org" reads). */
export const isAnyOrgStaff = async (ctx: RequestContext): Promise<boolean> => {
  if (isPlatformAdmin(ctx)) return true;
  const userId = userIdOf(ctx);
  return userId ? (await ctx.deps.repos.memberships.orgsOfUser(userId)).length > 0 : false;
};
