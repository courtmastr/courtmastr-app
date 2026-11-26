// Allow-list serializers from stored items to the contract's response schemas. Internal attributes (keys, counters,
// `archived`, PII from other items) are never copied implicitly.
import type { Schema } from '@courtmastr/api-types';
import type { UserPrincipal } from './auth/principal';
import type { TournamentMembership, TournamentRecord, UserProfile } from './data/repositories';

type User = Schema<'User'>;
type Tournament = Schema<'Tournament'>;
type TournamentMember = Schema<'TournamentMember'>;

const defined = <T extends object>(value: T): T => Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;

/** Display-only platform role (UserRole): `admin` from the Cognito group; everyone else is `viewer` (SEC-01). */
export const platformRole = (principal: UserPrincipal | null): User['role'] => (principal?.isPlatformAdmin ? 'admin' : 'viewer');

export const userToApi = (profile: UserProfile, principal: UserPrincipal): User =>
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
    status: t.status,
    state: t.state as Tournament['state'],
    startDate: t.startDate,
    endDate: t.endDate,
    registrationDeadline: t.registrationDeadline,
    location: t.location,
    maxParticipants: t.maxParticipants,
    settings: t.settings as Tournament['settings'],
    orgId: t.orgId,
    createdBy: t.createdBy,
    slug: t.slug,
    version: t.ver,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
  });

export const memberToApi = (m: TournamentMembership, displayName?: string): TournamentMember =>
  defined<TournamentMember>({
    userId: m.userId,
    displayName,
    role: m.role,
    isOwner: m.isOwner,
    addedBy: m.addedBy,
    addedAt: m.addedAt,
  });
