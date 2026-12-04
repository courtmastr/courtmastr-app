// Steps 4 and 5 (ADR-001 4.4): resolve the operation's `resource` template and evaluate `x-courtmastr-authz.anyOf`.
// Default deny: an operation without an entry, an unknown term, or a resource that cannot be resolved grants nothing.
// Authority comes only from server-owned items (membership items) and the Cognito `admin` group (SEC-01, SEC-02).
import { AUTHZ_TERMS, type AuthzTerm, type OperationAuthz } from '@courtmastr/api-schema';
import { isPartnerTerm, partnerScopeMeets, type PartnerPrincipal, type PartnerTerm, type Principal, type UserPrincipal, type VolunteerPrincipal } from '../auth/principal';
import type { AppDeps } from '../context';
import { ID_PATTERN } from '../data/keys';
import type { OrgMembership, TournamentMembership } from '../data/repositories';
import { errors } from '../http/problem';
import type { ApiRequest } from '../http/types';
import { keys } from '../data/keys';
import { cacheKeys } from './membership-cache';

export interface ResourceRef {
  readonly kind: string;
  readonly id: string;
}

const TEMPLATE = /^([a-zA-Z-]+):\{([A-Za-z.]+)\}$/;
const KIOSK_ROUTE = /^[A-Z]+ \/tournaments\/\{tournamentId\}\/kiosk\//;
const SESSION_SCOPED_ROUTE = /^[A-Z]+ \/volunteer-sessions\//;
/**
 * Collection routes whose `self` grant means "the caller's own records": the handler scopes the result to the caller
 * (listMergeRequests shows only the caller's requests; createMergeRequest needs a link to the source or target
 * player; getPlatformOperation checks the creator).
 */
const SELF_SCOPED_ROUTES = new Set(['GET /merge-requests', 'POST /merge-requests', 'GET /operations/{operationId}']);
/** POST routes that compute a result and write nothing; a suspended (read-only) org may still call them. */
const SUSPENSION_READ_ROUTES = new Set(['POST /tournaments/{tournamentId}/venue-days/{day}/schedule/preview']);
/** Membership removals; a user may always remove themself, even from a suspended org. */
const SUSPENSION_LEAVE_ROUTES = new Set(['DELETE /orgs/{orgId}/members/{userId}', 'DELETE /tournaments/{tournamentId}/members/{userId}']);
/** Registration routes where `self` is the registrant (and, for reads, the partner). */
const REGISTRATION_SELF_ROUTES: Record<string, 'registrant' | 'registrantOrPartner'> = {
  'GET /tournaments/{tournamentId}/registrations/{registrationId}': 'registrantOrPartner',
  'POST /tournaments/{tournamentId}/registrations/{registrationId}/withdraw': 'registrant',
  // Player self check-in from the app: the registrant or the partner, each for their own player (the handler).
  'POST /tournaments/{tournamentId}/registrations/{registrationId}/self-check-in': 'registrantOrPartner',
};

/**
 * Routes no partner key is ever granted on, whatever an operation's `anyOf` lists (INT-02, the same belt and braces
 * as the kiosk rule below): memberships, partner credentials, volunteer PINs and sessions, kiosk routes, every
 * platform-level or caller-owned collection, and deleting an organization.
 */
export const PARTNER_FORBIDDEN_ROUTES: readonly RegExp[] = [
  /\/members(\/|$)/,
  /\/partner-credentials(\/|$)/,
  /\/volunteer-access(\/|$)/,
  /\/kiosk\//,
  /^[A-Z]+ \/(admin|users|me|volunteer-sessions|operations|merge-requests|reviews|bug-reports|uploads|players|public)(\/|$)/,
  /^DELETE \/orgs\/\{orgId\}$/,
];

/**
 * The static part of the partner rule (method, scope, forbidden routes), checked before the body is validated so a
 * key whose scope cannot reach the route always gets 403, never a field list (T-35). The org check stays in authorize().
 */
export const partnerMayReach = (operation: OperationAuthz | undefined, principal: PartnerPrincipal, routeKey: string): boolean => {
  if (PARTNER_FORBIDDEN_ROUTES.some((route) => route.test(routeKey))) return false;
  const method = routeKey.split(' ')[0];
  return (operation?.authz.anyOf ?? []).some(
    (term) => isPartnerTerm(term) && (term !== 'partner:read' || method === 'GET') && partnerScopeMeets(principal.scope, term),
  );
};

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
  private ownOrgsPromise?: Promise<OrgMembership[]>;
  private selfPromise?: Promise<boolean>;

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

  /**
   * `partner:read` / `partner:sync` / `partner:manage` (INT-02, ARCH-02). Granted only when all of these hold:
   *   - the term fits the method (`partner:read` on GET only) and the credential's scope (scopes are ordered
   *     read < sync < manage, and a term is met by its own scope and every wider one);
   *   - the route is not one of PARTNER_FORBIDDEN_ROUTES;
   *   - the operation's resource is an org or a tournament, and the org that owns it is the credential's org.
   * A tournament of another org, an unknown tournament and an operation without such a resource all grant nothing,
   * so the caller gets the same 403 a user of another org gets.
   */
  private async partnerSatisfies(principal: PartnerPrincipal, term: PartnerTerm): Promise<boolean> {
    const method = this.request.routeKey.split(' ')[0];
    if (term === 'partner:read' && method !== 'GET') return false;
    if (!partnerScopeMeets(principal.scope, term)) return false;
    if (PARTNER_FORBIDDEN_ROUTES.some((route) => route.test(this.request.routeKey))) return false;
    const kind = this.resource?.kind;
    if (kind !== 'org' && kind !== 'tournament') return false;
    const orgId = await this.resourceOrgId();
    return orgId !== null && orgId === principal.orgId;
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

  /**
   * A suspended org is read-only: true when this request would change something in a suspended org or one of its
   * tournaments. Platform admins are exempt (they suspend, unsuspend and repair), as are write-free POSTs and a user
   * removing themself. Cached like memberships, so a
   * suspension reaches every container within the cache TTL.
   */
  async blockedBySuspension(): Promise<boolean> {
    const method = this.request.routeKey.split(' ')[0];
    if (method === 'GET' || method === 'HEAD' || this.isPlatformAdmin) return false;
    const routeKey = this.request.routeKey;
    if (SUSPENSION_READ_ROUTES.has(routeKey)) return false;
    const userId = this.user?.userId;
    if (SUSPENSION_LEAVE_ROUTES.has(routeKey) && Boolean(userId) && this.request.pathParams.userId === userId) return false;
    const orgId = await this.resourceOrgId();
    if (!orgId) return false;
    return this.deps.membershipCache.get(
      cacheKeys.orgSuspended(orgId),
      async () => (await this.deps.repos.orgs.get(orgId, { consistent: true }))?.suspended ?? false,
    );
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

  /** Every org membership of the caller (AP17b), for org terms on routes without an org or tournament resource. */
  ownOrgMemberships(): Promise<OrgMembership[]> {
    const userId = this.user?.userId;
    if (!userId) return Promise.resolve([]);
    this.ownOrgsPromise ??= this.deps.repos.memberships.orgsOfUser(userId);
    return this.ownOrgsPromise;
  }

  /** platform:admin or org:admin of the resource's org. */
  async isOrgAdminOrPlatformAdmin(): Promise<boolean> {
    if (this.isPlatformAdmin) return true;
    return (await this.orgMembership())?.role === 'admin';
  }

  /** platform:admin, or org:admin or org:organizer of the resource's org: who may touch the org's shared courts (spec 03). */
  async isOrgStaff(): Promise<boolean> {
    if (this.isPlatformAdmin) return true;
    const role = (await this.orgMembership())?.role;
    return role === 'admin' || role === 'organizer';
  }

  /** Owner of the tournament, org:admin or platform:admin: who may manage organizers (SEC-02). */
  async canManageOrganizers(): Promise<boolean> {
    if (await this.isOrgAdminOrPlatformAdmin()) return true;
    const membership = await this.tournamentMembership();
    return membership?.role === 'organizer' && membership.isOwner;
  }

  /**
   * `self`: a /me route, the path/resource user id is the caller, or the resource belongs to the caller: the player
   * linked to the caller (USER#u / PLAYER#p), the caller's merge request or upload, or a registration whose
   * registrant (or, for reads, partner) is the caller. Every fact comes from a server-owned item.
   */
  private isSelf(): Promise<boolean> {
    this.selfPromise ??= this.resolveSelf();
    return this.selfPromise;
  }

  private async resolveSelf(): Promise<boolean> {
    const userId = this.user?.userId;
    if (!this.user) return false;
    const pathUser = this.request.pathParams.userId;
    if (pathUser !== undefined) return Boolean(userId) && pathUser === userId;
    const resource = this.resource;
    if (resource?.kind === 'user') return Boolean(userId) && resource.id === userId;
    if (resource && !userId) return false;
    if (resource && userId) {
      const table = this.deps.table;
      switch (resource.kind) {
        case 'player':
          return Boolean(await table.get(keys.userPlayerLink(userId, resource.id), { consistent: true }));
        case 'mergeRequest':
          return (await table.get(keys.mergeRequest(resource.id), { consistent: true }))?.requestedBy === userId;
        case 'upload':
          return (await table.get(keys.upload(resource.id), { consistent: true }))?.ownerId === userId;
        case 'tournament': {
          const rule = REGISTRATION_SELF_ROUTES[this.request.routeKey];
          const registrationId = this.request.pathParams.registrationId;
          if (!rule || !registrationId || !ID_PATTERN.test(registrationId)) return false;
          return this.isRegistrationSelf(resource.id, registrationId, userId, rule);
        }
        default:
          return false;
      }
    }
    const template = this.request.routeKey.split(' ')[1] ?? '';
    if (template === '/me' || template.startsWith('/me/')) return true;
    return Boolean(userId) && SELF_SCOPED_ROUTES.has(this.request.routeKey);
  }

  private async isRegistrationSelf(tournamentId: string, registrationId: string, userId: string, rule: 'registrant' | 'registrantOrPartner'): Promise<boolean> {
    const registration = await this.deps.repos.registrations.get(tournamentId, registrationId);
    if (!registration) return false;
    if (registration.registeredBy === userId && registration.selfRegistered === true) return true;
    const playerIds = rule === 'registrant' ? [registration.playerId] : [registration.playerId, registration.partnerPlayerId];
    for (const playerId of playerIds) {
      if (!playerId) continue;
      if ((await this.deps.repos.players.get(tournamentId, playerId))?.userId === userId) return true;
    }
    return false;
  }

  /**
   * Org terms mean "that role in any org" only when the operation declares no org or tournament resource. Decided
   * from the declared template, never from the resolved resource, so an unresolvable org/tournament reference
   * cannot widen the grant (default deny). The pre-routing context (no template) never widens.
   */
  private get orgTermsMeanAnyOrg(): boolean {
    const template = this.resourceTemplate;
    if (template === undefined) return false;
    if (template === null) return true;
    const kind = TEMPLATE.exec(template)?.[1];
    return kind !== undefined && kind !== 'org' && kind !== 'tournament';
  }

  async satisfies(term: AuthzTerm): Promise<boolean> {
    const principal = this.principal;
    // A partner key holds no user, membership or volunteer authority: only the partner terms can grant it anything.
    if (principal.kind === 'partner') {
      return isPartnerTerm(term) ? this.partnerSatisfies(principal, term) : false;
    }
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
        const role = term === 'org:admin' ? 'admin' : 'organizer';
        // Without an org or tournament resource (global players, merge requests, slug checks) the term means
        // "that role in any org" (spec notes: "Membership in any org").
        if (this.orgTermsMeanAnyOrg) return (await this.ownOrgMemberships()).some((m) => m.role === role);
        const membership = await this.orgMembership();
        return membership?.role === role;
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
      case 'partner:read':
      case 'partner:sync':
      case 'partner:manage':
        // Only a partner principal (handled above) can hold a partner term.
        return false;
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
      if (await ctx.blockedBySuspension()) {
        throw errors.forbidden('ORG_SUSPENDED', 'This organization is suspended. Changes are turned off until the suspension is lifted.');
      }
      ctx.grantedBy = term;
      return;
    }
  }
  if (ctx.principal.kind === 'user' && ctx.principal.userId === null && anyOf.some((t) => t !== 'authenticated' && t !== 'platform:admin')) {
    throw errors.forbidden('PROFILE_NOT_CREATED', 'Create your profile with POST /me before using this operation.');
  }
  throw errors.forbidden();
};
