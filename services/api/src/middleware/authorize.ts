// Steps 4 and 5 (ADR-001 4.4): resolve the operation's `resource` template and evaluate `x-courtmastr-authz.anyOf`.
// Default deny: an operation without an entry, an unknown term, or a resource that cannot be resolved grants nothing.
// Authority comes only from server-owned items (membership items) and the Cognito `admin` group (SEC-01, SEC-02).
import { AUTHZ_TERMS, type AuthzTerm, type OperationAuthz } from '@courtmastr/api-schema';
import type { Principal, UserPrincipal, VolunteerPrincipal } from '../auth/principal';
import type { AppDeps } from '../context';
import { ID_PATTERN } from '../data/keys';
import type { OrgMembership, TournamentMembership } from '../data/repositories';
import { errors } from '../http/problem';
import type { ApiRequest } from '../http/types';
import { cacheKeys } from './membership-cache';

export interface ResourceRef {
  readonly kind: string;
  readonly id: string;
}

const TEMPLATE = /^([a-zA-Z-]+):\{([A-Za-z.]+)\}$/;
const KIOSK_ROUTE = /^[A-Z]+ \/tournaments\/\{tournamentId\}\/kiosk\//;
const SESSION_SCOPED_ROUTE = /^[A-Z]+ \/volunteer-sessions\//;

/** Resolves `tournament:{tournamentId}` or `org:{body.orgId}` against validated path params and body. */
export const resolveResource = (template: string | null, request: ApiRequest): ResourceRef | null => {
  if (!template) return null;
  const match = TEMPLATE.exec(template);
  if (!match) return null;
  const [, kind, ref] = match;
  let value: unknown;
  if (ref.startsWith('body.')) {
    const body = request.body;
    value = typeof body === 'object' && body !== null ? (body as Record<string, unknown>)[ref.slice(5)] : undefined;
  } else {
    value = request.pathParams[ref];
  }
  return typeof value === 'string' && ID_PATTERN.test(value) ? { kind, id: value } : null;
};

const TOURNAMENT_ROLES_FOR: Partial<Record<AuthzTerm, readonly string[]>> = {
  'tournament:organizer': ['organizer'],
  // organizer implies scorekeeper and checkin (spec security model)
  'tournament:scorekeeper': ['organizer', 'scorekeeper'],
  'tournament:checkin': ['organizer', 'checkin'],
};

/**
 * Lazily loaded, memoized authorization facts for one request. Handlers use it for rules that depend on who the
 * caller is (e.g. only owners manage organizers) without re-implementing membership lookups.
 */
export class AuthzContext {
  grantedBy: AuthzTerm | null = null;
  private tournamentMembershipPromise?: Promise<TournamentMembership | null>;
  private readonly orgMembershipPromises = new Map<string, Promise<OrgMembership | null>>();
  private tournamentOrgPromise?: Promise<string | null>;

  /**
   * @param resourceTemplate the operation's `resource` template. `null` (declared without one) lets the
   *   session-scoped `/volunteer-sessions/*` routes take their scope from the volunteer token itself (spec notes).
   */
  constructor(
    readonly principal: Principal,
    readonly resource: ResourceRef | null,
    private readonly deps: AppDeps,
    private readonly request: ApiRequest,
    private readonly resourceTemplate?: string | null,
  ) {}

  /** The volunteer token's tournament is the resource tournament, or the route is session-scoped (no resource). */
  private volunteerInScope(principal: VolunteerPrincipal): boolean {
    if (this.resource) return this.resource.kind === 'tournament' && principal.tournamentId === this.resource.id;
    return this.resourceTemplate === null && SESSION_SCOPED_ROUTE.test(this.request.routeKey);
  }

  get user(): UserPrincipal | null {
    return this.principal.kind === 'user' ? this.principal : null;
  }

  get isPlatformAdmin(): boolean {
    return this.user?.isPlatformAdmin === true;
  }

  get tournamentId(): string | null {
    return this.resource?.kind === 'tournament' ? this.resource.id : null;
  }

  /** The caller's membership in the resource tournament (cached per container, ADR 4.4 step 5). */
  tournamentMembership(): Promise<TournamentMembership | null> {
    const userId = this.user?.userId;
    const tournamentId = this.tournamentId;
    if (!userId || !tournamentId) return Promise.resolve(null);
    this.tournamentMembershipPromise ??= this.deps.membershipCache.get(cacheKeys.tournamentMember(tournamentId, userId), () =>
      this.deps.repos.memberships.getTournamentMember(tournamentId, userId),
    );
    return this.tournamentMembershipPromise;
  }

  /** The org that owns the resource: the org itself, or the tournament's org (org roles apply to its tournaments). */
  resourceOrgId(): Promise<string | null> {
    if (this.resource?.kind === 'org') return Promise.resolve(this.resource.id);
    const tournamentId = this.tournamentId;
    if (!tournamentId) return Promise.resolve(null);
    this.tournamentOrgPromise ??= this.deps.membershipCache.get(cacheKeys.tournamentOrg(tournamentId), async () => {
      const tournament = await this.deps.repos.tournaments.get(tournamentId);
      return tournament?.orgId ?? null;
    });
    return this.tournamentOrgPromise;
  }

  async orgMembership(): Promise<OrgMembership | null> {
    const userId = this.user?.userId;
    const orgId = await this.resourceOrgId();
    if (!userId || !orgId) return null;
    let promise = this.orgMembershipPromises.get(orgId);
    if (!promise) {
      promise = this.deps.membershipCache.get(cacheKeys.orgMember(orgId, userId), () => this.deps.repos.memberships.getOrgMember(orgId, userId));
      this.orgMembershipPromises.set(orgId, promise);
    }
    return promise;
  }

  /** platform:admin or org:admin of the resource's org. */
  async isOrgAdminOrPlatformAdmin(): Promise<boolean> {
    if (this.isPlatformAdmin) return true;
    return (await this.orgMembership())?.role === 'admin';
  }

  /** Owner of the tournament, org:admin or platform:admin: who may manage organizers (SEC-02). */
  async canManageOrganizers(): Promise<boolean> {
    if (await this.isOrgAdminOrPlatformAdmin()) return true;
    const membership = await this.tournamentMembership();
    return membership?.role === 'organizer' && membership.isOwner;
  }

  /** `self`: a /me route, or the path/resource user id is the caller. */
  private isSelf(): boolean {
    const userId = this.user?.userId;
    if (!this.user) return false;
    const pathUser = this.request.pathParams.userId;
    if (pathUser !== undefined) return Boolean(userId) && pathUser === userId;
    if (this.resource?.kind === 'user') return Boolean(userId) && this.resource.id === userId;
    if (this.resource) return false;
    const template = this.request.routeKey.split(' ')[1] ?? '';
    return template === '/me' || template.startsWith('/me/');
  }

  async satisfies(term: AuthzTerm): Promise<boolean> {
    const principal = this.principal;
    switch (term) {
      case 'public':
        return true;
      case 'authenticated':
        return principal.kind === 'user';
      case 'self':
        return this.isSelf();
      case 'platform:admin':
        return this.isPlatformAdmin;
      case 'org:admin':
      case 'org:organizer': {
        // Exact role match: an org admin is not implicitly an org organizer unless the operation lists org:admin.
        const membership = await this.orgMembership();
        return membership?.role === (term === 'org:admin' ? 'admin' : 'organizer');
      }
      case 'tournament:organizer':
      case 'tournament:scorekeeper':
      case 'tournament:checkin': {
        const membership = await this.tournamentMembership();
        return membership !== null && (TOURNAMENT_ROLES_FOR[term] ?? []).includes(membership.role);
      }
      case 'volunteer:scorekeeper':
      case 'volunteer:checkin':
        return (
          principal.kind === 'volunteer' &&
          principal.mode === 'staff' &&
          principal.role === term.slice('volunteer:'.length) &&
          this.volunteerInScope(principal)
        );
      case 'volunteer:kiosk':
        // SEC-08: a kiosk session works only on /kiosk/* (and on its own session routes), never on staff routes,
        // even if a future operation listed volunteer:kiosk by mistake.
        return (
          principal.kind === 'volunteer' &&
          principal.mode === 'kiosk' &&
          principal.role === 'checkin' &&
          this.volunteerInScope(principal) &&
          (KIOSK_ROUTE.test(this.request.routeKey) || SESSION_SCOPED_ROUTE.test(this.request.routeKey))
        );
      default:
        // public-ticket is a WebSocket-only credential; anything else is unknown. Default deny.
        return false;
    }
  }
}

/** Evaluates `anyOf` in declaration order and records the first term that grants access; otherwise 403. */
export const authorize = async (operation: OperationAuthz | undefined, ctx: AuthzContext): Promise<void> => {
  const anyOf = operation?.authz.anyOf ?? [];
  for (const term of anyOf) {
    if (!(AUTHZ_TERMS as readonly string[]).includes(term)) continue;
    if (await ctx.satisfies(term)) {
      ctx.grantedBy = term;
      return;
    }
  }
  if (ctx.principal.kind === 'user' && ctx.principal.userId === null && anyOf.some((t) => t !== 'authenticated' && t !== 'platform:admin')) {
    throw errors.forbidden('PROFILE_NOT_CREATED', 'Create your profile with POST /me before using this operation.');
  }
  throw errors.forbidden();
};
