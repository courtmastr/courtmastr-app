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

export type Principal = UserPrincipal | VolunteerPrincipal | AnonymousPrincipal;

/** The only Cognito group that grants authority (platform:admin). */
export const PLATFORM_ADMIN_GROUP = 'admin';

/** Scope for idempotency records and rate counters: `u`, `sub:<sub>` before the profile exists, or `vol:<sessionId>`. */
export const principalScope = (principal: Principal): string | null => {
  if (principal.kind === 'user') return principal.userId ?? `sub:${principal.sub}`;
  if (principal.kind === 'volunteer') return `vol:${principal.sessionId}`;
  return null;
};
