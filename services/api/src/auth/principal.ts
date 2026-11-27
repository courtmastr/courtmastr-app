// The authenticated caller, built by the authentication middleware before any authz lookup.

export interface UserPrincipal {
  readonly kind: 'user';
  /** Cognito sub (never stored as an authority reference; R1). */
  readonly sub: string;
  /** Internal user id (`custom:uid` claim or the COGNITO#<sub> link). Null until the profile exists. */
  readonly userId: string | null;
  readonly groups: readonly string[];
  readonly isPlatformAdmin: boolean;
  readonly email?: string;
}

export interface VolunteerPrincipal {
  readonly kind: 'volunteer';
  readonly tournamentId: string;
  readonly role: 'scorekeeper' | 'checkin';
  readonly mode: 'staff' | 'kiosk';
  readonly sessionId: string;
  readonly pinRevision: number;
  /** Token expiry (epoch ms). */
  readonly expiresAtMs: number;
}

export interface AnonymousPrincipal {
  readonly kind: 'anonymous';
}

/**
 * A partner system (facility software) calling with a hashed API key (`Authorization: Bearer cmk_...`, INT-01).
 * The credential belongs to exactly one organization; `scope` is read, sync or manage (organizer-equivalent), ordered read < sync < manage.
 */
export interface PartnerPrincipal {
  readonly kind: 'partner';
  readonly credentialId: string;
  readonly orgId: string;
  readonly scope: 'read' | 'sync' | 'manage';
}

export type Principal = UserPrincipal | VolunteerPrincipal | PartnerPrincipal | AnonymousPrincipal;

/** The only Cognito group that grants authority (platform:admin). */
export const PLATFORM_ADMIN_GROUP = 'admin';

/**
 * Scope for idempotency records and rate counters: `u`, `sub:<sub>` before the profile exists, `vol:<sessionId>`,
 * or `partner:<credentialId>` (one scope per credential, so two partners never share a counter or a replay).
 */
export const principalScope = (principal: Principal): string | null => {
  if (principal.kind === 'user') return principal.userId ?? `sub:${principal.sub}`;
  if (principal.kind === 'volunteer') return `vol:${principal.sessionId}`;
  if (principal.kind === 'partner') return `partner:${principal.credentialId}`;
  return null;
};

/**
 * The actor id recorded for a partner credential (audit entries, `createdBy`, `registeredBy`, ...). It matches the
 * spec's `Id` pattern, so it is safe wherever a user id is serialized or looked up, and it can never equal a user
 * id: those are server-generated ULIDs without a hyphen.
 */
export const PARTNER_ACTOR_PREFIX = 'partner-';
export const partnerActorId = (credentialId: string): string => `${PARTNER_ACTOR_PREFIX}${credentialId}`;

/** The authz terms a partner key can hold (INT-02, ARCH-02). */
export type PartnerTerm = 'partner:read' | 'partner:sync' | 'partner:manage';

export const isPartnerTerm = (term: string): term is PartnerTerm => term === 'partner:read' || term === 'partner:sync' || term === 'partner:manage';

const PARTNER_SCOPE_RANK: Readonly<Record<PartnerPrincipal['scope'], number>> = { read: 0, sync: 1, manage: 2 };

/** Scopes are ordered read < sync < manage: a term is met by its own scope and every wider one. */
export const partnerScopeMeets = (scope: PartnerPrincipal['scope'], term: PartnerTerm): boolean =>
  PARTNER_SCOPE_RANK[scope] >= PARTNER_SCOPE_RANK[term.slice('partner:'.length) as PartnerPrincipal['scope']];
