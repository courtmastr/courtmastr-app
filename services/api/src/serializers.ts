// Allow-list serializers from stored items to the contract's response schemas. Internal attributes (keys, counters,
// `archived`, PII from other items) are never copied implicitly.
import type { Schema } from '@courtmastr/api-types';
import type { UserPrincipal } from './auth/principal';
import type { OrgMembership, TournamentMembership, TournamentRecord, UserProfile, VolunteerSecretRecord } from './data/repositories';
import type { TournamentSponsorRecord } from './data/repositories/tournaments';
import { tournamentEntitlementsToApi } from './realtime/entitlements';

type User = Schema<'User'>;
type Tournament = Schema<'Tournament'>;
type TournamentMember = Schema<'TournamentMember'>;
type OrganizationMember = Schema<'OrganizationMember'>;
type VolunteerAccessEntry = Schema<'TournamentVolunteerAccessEntry'>;

const defined = <T extends object>(value: T): T => Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;

/** Who the user is in the directory: only the `admin` group matters for the role (R3). */
export type UserDirectoryView = Pick<UserPrincipal, 'isPlatformAdmin' | 'email'>;

/** Display-only platform role (UserRole): `admin` from the Cognito group; everyone else is `viewer` (SEC-01). */
export const platformRole = (principal: UserDirectoryView | null): User['role'] => (principal?.isPlatformAdmin ? 'admin' : 'viewer');

export const userToApi = (profile: UserProfile, principal: UserDirectoryView): User =>
  defined<User>({
    id: profile.user.id,
    email: profile.contact?.email ?? principal.email ?? '',
    displayName: profile.user.displayName,
    phone: profile.contact?.phone,
    role: platformRole(principal),
    photoUrl: profile.user.photoUrl,
    isActive: profile.user.isActive,
    lastLoginAt: profile.user.lastLoginAt,
    createdAt: profile.user.createdAt,
    updatedAt: profile.user.updatedAt,
    activeOrgId: profile.user.activeOrgId ?? null,
  });

export const tournamentToApi = (t: TournamentRecord): Tournament =>
  defined<Tournament>({
    id: t.id,
    name: t.name,
    description: t.description,
    sport: t.sport,
    format: t.format as Tournament['format'],
    kind: t.kind,
    status: t.status,
    state: t.state as Tournament['state'],
    startDate: t.startDate,
    endDate: t.endDate,
    registrationDeadline: t.registrationDeadline,
    location: t.location,
    venueId: t.venueId,
    timezone: t.timezone,
    maxParticipants: t.maxParticipants,
    settings: t.settings as Tournament['settings'],
    orgId: t.orgId,
    createdBy: t.createdBy,
    tournamentLogo: t.tournamentLogo === undefined ? undefined : t.tournamentLogo ? defined({ url: t.tournamentLogo.url, uploadedAt: t.tournamentLogo.uploadedAt }) : null,
    sponsors: t.sponsors ? [...t.sponsors].sort((a, b) => a.displayOrder - b.displayOrder).map(sponsorToApi) : undefined,
    slug: t.slug,
    publicSnapshot: t.publicSnapshot === undefined ? undefined : t.publicSnapshot ? defined({ pushedAt: t.publicSnapshot.pushedAt, pushedBy: t.publicSnapshot.pushedBy, storageUrl: t.publicSnapshot.storageUrl }) : null,
    externalRefs: t.externalRefs?.length ? [...t.externalRefs] : undefined,
    entitlements: tournamentEntitlementsToApi(t),
    version: t.ver,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
  });

/** Sponsor allow-list (tournament and org sponsors share the shape). `logoPath` is the bucket key: staff views only. */
export const sponsorToApi = (s: TournamentSponsorRecord): Schema<'TournamentSponsor'> =>
  defined({ id: s.id, name: s.name, logoUrl: s.logoUrl, logoPath: s.logoPath, website: s.website, displayOrder: s.displayOrder });

export const memberToApi = (m: TournamentMembership, displayName?: string): TournamentMember =>
  defined<TournamentMember>({
    userId: m.userId,
    displayName,
    role: m.role,
    isOwner: m.isOwner,
    addedBy: m.addedBy,
    addedAt: m.addedAt,
  });

export const orgMemberToApi = (
  m: OrgMembership,
  extra: { displayName?: string; email?: string; isPlatformAdmin?: boolean } = {},
): OrganizationMember => defined<OrganizationMember>({ uid: m.userId, role: m.role, joinedAt: m.joinedAt ?? '', ...extra });

/**
 * PIN status only (SEC-05): the hash, salt and any session data never leave the server. `lockedUntil` is shown only
 * while the lock is in force.
 */
export const volunteerAccessToApi = (secret: VolunteerSecretRecord | null | undefined, now: Date): VolunteerAccessEntry => {
  if (!secret) return { enabled: false, pinRevision: 0, lockedUntil: null };
  const locked = secret.lockedUntil && Date.parse(secret.lockedUntil) > now.getTime() ? secret.lockedUntil : null;
  return defined<VolunteerAccessEntry>({
    enabled: secret.enabled,
    pinRevision: secret.pinRevision,
    pinSetAt: secret.pinSetAt,
    updatedBy: secret.updatedBy,
    updatedAt: secret.updatedAt,
    lockedUntil: locked,
  });
};
