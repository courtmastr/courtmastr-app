// API resource -> SPA model mappers (E8). The API speaks ISO date-time strings and string IDs; the views still
// use the SPA models from src/types (Dates, numeric brackets-manager stage IDs). Mapping lives here, once.
import { toDate, type Schema } from '@/services/api';
import type {
  Category,
  Court,
  GlobalPlayer,
  Match,
  Organization,
  OrganizationMember,
  OrgSponsor,
  Player,
  Registration,
  Tournament,
  TournamentSponsor,
  TournamentFormat,
} from '@/types';

type ApiTournament = Schema<'Tournament'>;
type ApiCategory = Schema<'Category'>;
type ApiCourt = Schema<'Court'>;
type ApiRegistration = Schema<'Registration'>;
type ApiPlayer = Schema<'Player'>;
type ApiGlobalPlayer = Schema<'GlobalPlayer'>;
type ApiOrganization = Schema<'Organization'>;
type ApiMatch = Schema<'Match'>;

/** brackets-manager stage IDs are numbers in the SPA's bracket code and strings on the wire. */
const toStageId = (value: string | null | undefined): number | null | undefined => {
  if (value === null) return null;
  if (value === undefined || value === '') return undefined;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : undefined;
};

const sponsorOf = <T extends { logoPath?: string }>(sponsor: T): T & { logoPath: string } => ({ ...sponsor, logoPath: sponsor.logoPath ?? '' });

export const mapTournament = (t: ApiTournament): Tournament => ({
  id: t.id,
  name: t.name,
  description: t.description,
  sport: t.sport,
  format: t.format,
  ...(t.kind ? { kind: t.kind } : {}),
  status: t.status,
  state: t.state,
  startDate: toDate(t.startDate) ?? new Date(),
  endDate: toDate(t.endDate) ?? new Date(),
  registrationDeadline: toDate(t.registrationDeadline),
  location: t.location,
  maxParticipants: t.maxParticipants,
  settings: { ...t.settings },
  orgId: t.orgId,
  venueId: t.venueId,
  createdBy: t.createdBy,
  tournamentLogo: t.tournamentLogo
    ? { url: t.tournamentLogo.url, storagePath: t.tournamentLogo.storagePath ?? '', uploadedAt: toDate(t.tournamentLogo.uploadedAt) }
    : null,
  sponsors: (t.sponsors ?? []).map((s): TournamentSponsor => sponsorOf(s)),
  slug: t.slug,
  publicSnapshot: t.publicSnapshot?.pushedAt
    ? { pushedAt: toDate(t.publicSnapshot.pushedAt) ?? new Date(), pushedBy: t.publicSnapshot.pushedBy ?? '', storageUrl: t.publicSnapshot.storageUrl ?? '' }
    : undefined,
  createdAt: toDate(t.createdAt) ?? new Date(),
  updatedAt: toDate(t.updatedAt) ?? new Date(),
});

export const mapCategory = (c: ApiCategory): Category => ({
  id: c.id,
  tournamentId: c.tournamentId,
  name: c.name,
  type: c.type,
  gender: c.gender,
  ageGroup: c.ageGroup,
  // A league session's hidden `league_session` category is left out of category lists (spec 05); the SPA's league
  // screens (5b) read sessions, never categories, so a category the SPA maps always has a tournament format.
  format: c.format as TournamentFormat,
  maxParticipants: c.maxParticipants,
  minParticipants: c.minParticipants,
  minGamesGuaranteed: c.minGamesGuaranteed,
  seedingEnabled: c.seedingEnabled,
  scoringOverrideEnabled: c.scoringOverrideEnabled,
  scoringConfig: c.scoringConfig ?? null,
  eliminationScoringEnabled: c.eliminationScoringEnabled,
  eliminationScoringConfig: c.eliminationScoringConfig ?? null,
  status: c.status,
  stageId: toStageId(c.stageId),
  poolStageId: toStageId(c.poolStageId),
  eliminationStageId: toStageId(c.eliminationStageId),
  poolPhase: c.poolPhase ?? null,
  poolGroupCount: c.poolGroupCount,
  poolQualifiersPerGroup: c.poolQualifiersPerGroup,
  poolQualifiedRegistrationIds: c.poolQualifiedRegistrationIds,
  qualifierCount: c.qualifierCount,
  qualifierCutMode: c.qualifierCutMode ?? null,
  teamsPerPool: c.teamsPerPool,
  poolSeedingMethod: c.poolSeedingMethod ?? null,
  levelingEnabled: c.levelingEnabled,
  levelingStatus: c.levelingStatus ?? null,
  recommendedLevelMode: c.recommendedLevelMode ?? null,
  selectedLevelMode: c.selectedLevelMode ?? null,
  levelCount: c.levelCount,
  levelsVersion: c.levelsVersion,
  poolCompletedAt: c.poolCompletedAt === null ? null : toDate(c.poolCompletedAt),
  rankingPresetOverride: c.rankingPresetOverride ?? null,
  progressionModeOverride: c.progressionModeOverride ?? null,
  checkInOpen: c.checkInOpen,
  checkInClosedAt: c.checkInClosedAt === null ? null : toDate(c.checkInClosedAt),
  createdAt: toDate(c.createdAt) ?? new Date(),
  updatedAt: toDate(c.updatedAt) ?? new Date(),
});

export const mapCourt = (c: ApiCourt): Court => ({
  id: c.id,
  tournamentId: c.tournamentId,
  name: c.name,
  number: c.number,
  status: c.status,
  currentMatchId: c.currentMatchId ?? undefined,
  createdAt: toDate(c.createdAt) ?? new Date(),
  updatedAt: toDate(c.updatedAt) ?? new Date(),
});

export const mapRegistration = (r: ApiRegistration): Registration => ({
  id: r.id,
  tournamentId: r.tournamentId,
  categoryId: r.categoryId,
  participantType: r.participantType,
  playerId: r.playerId,
  teamId: r.teamId,
  partnerPlayerId: r.partnerPlayerId,
  teamName: r.teamName,
  status: r.status,
  isCheckedIn: r.isCheckedIn,
  participantPresence: r.participantPresence ? { ...r.participantPresence } : undefined,
  checkInSource: r.checkInSource,
  checkedInAt: toDate(r.checkedInAt),
  dailyCheckIns: r.dailyCheckIns
    ? Object.fromEntries(
        Object.entries(r.dailyCheckIns).map(([day, entry]) => [
          day,
          { checkedInAt: toDate(entry.checkedInAt), source: entry.source, presence: entry.presence ? { ...entry.presence } : undefined },
        ]),
      )
    : undefined,
  paymentStatus: r.paymentStatus,
  paymentNote: r.paymentNote,
  seed: r.seed ?? undefined,
  bibNumber: r.bibNumber ?? null,
  participantBibs: r.participantBibs ?? {},
  registeredBy: r.registeredBy,
  registeredAt: toDate(r.registeredAt) ?? new Date(),
  createdAt: toDate(r.createdAt),
  approvedAt: toDate(r.approvedAt),
  approvedBy: r.approvedBy,
});

export const mapPlayer = (p: ApiPlayer): Player => ({
  id: p.id,
  userId: p.userId ?? undefined,
  firstName: p.firstName,
  lastName: p.lastName,
  email: p.email ?? undefined,
  phone: p.phone ?? undefined,
  skillLevel: p.skillLevel ?? undefined,
  createdAt: toDate(p.createdAt) ?? new Date(),
  updatedAt: toDate(p.updatedAt) ?? new Date(),
});

/** The tournament player's link to the platform-wide identity (used for merges and history). */
export const globalPlayerIdOf = (p: ApiPlayer): string | undefined => p.globalPlayerId ?? undefined;

export const mapGlobalPlayer = (p: ApiGlobalPlayer): GlobalPlayer => ({
  id: p.id,
  firstName: p.firstName,
  lastName: p.lastName,
  skillLevel: p.skillLevel ?? null,
  userId: p.userId ?? null,
  isActive: p.isActive,
  isVerified: p.isVerified,
  identityStatus: p.identityStatus,
  mergedIntoPlayerId: p.mergedIntoPlayerId ?? null,
  createdAt: toDate(p.createdAt) ?? new Date(),
  updatedAt: toDate(p.updatedAt) ?? new Date(),
  stats: p.stats as GlobalPlayer['stats'],
});

/** A platform player summary (search results), with the fields a summary does not carry left empty. */
export const mapPlayerSummary = (p: Schema<'PlayerSummary'>): GlobalPlayer => ({
  id: p.id,
  firstName: p.firstName,
  lastName: p.lastName,
  isActive: true,
  isVerified: p.isVerified ?? false,
  identityStatus: p.identityStatus ?? 'active',
  createdAt: new Date(0),
  updatedAt: new Date(0),
  stats: { overall: { wins: 0, losses: 0, gamesPlayed: 0, tournamentsPlayed: p.tournamentsEntered ?? 0 } },
});

export const mapOrganization = (o: ApiOrganization): Organization => ({
  id: o.id,
  name: o.name,
  slug: o.slug,
  logoUrl: o.logoUrl ?? null,
  bannerUrl: o.bannerUrl ?? null,
  contactEmail: o.contactEmail ?? null,
  timezone: o.timezone ?? null,
  about: o.about ?? null,
  website: o.website ?? null,
  city: o.city ?? null,
  foundedYear: o.foundedYear ?? null,
  socialLinks: o.socialLinks ?? null,
  sponsors: (o.sponsors ?? []).map((s): OrgSponsor => sponsorOf(s)),
  suspended: o.suspended,
  suspendedAt: toDate(o.suspendedAt),
  suspendedBy: o.suspendedBy,
  entitlements: o.entitlements,
  createdAt: toDate(o.createdAt) ?? new Date(),
  updatedAt: toDate(o.updatedAt) ?? new Date(),
});

export const mapOrgMember = (m: Schema<'OrganizationMember'>): OrganizationMember => ({
  uid: m.uid,
  role: m.role,
  joinedAt: toDate(m.joinedAt) ?? new Date(),
  displayName: m.displayName,
  ...(m.email ? { email: m.email } : {}),
  ...(m.isPlatformAdmin !== undefined ? { isPlatformAdmin: m.isPlatformAdmin } : {}),
});

/** The public org page only gets the public projection; it carries no id, contact email or members. */
export const mapPublicOrganization = (o: Schema<'PublicOrganization'>): Organization => ({
  id: '',
  name: o.name,
  slug: o.slug,
  logoUrl: o.logoUrl ?? null,
  bannerUrl: o.bannerUrl ?? null,
  about: o.about ?? null,
  website: o.website ?? null,
  city: o.city ?? null,
  foundedYear: o.foundedYear ?? null,
  socialLinks: o.socialLinks ?? null,
  sponsors: (o.sponsors ?? []).map((s, index): OrgSponsor => ({
    id: `public-${index}`,
    name: s.name,
    logoUrl: s.logoUrl,
    logoPath: '',
    website: s.website,
    displayOrder: s.displayOrder ?? index,
  })),
  createdAt: new Date(0),
  updatedAt: new Date(0),
});

export const mapPublicTournamentSummary = (t: Schema<'PublicTournamentSummary'>): Tournament => ({
  id: t.id,
  name: t.name,
  slug: t.slug,
  status: t.status,
  format: 'single_elimination',
  startDate: toDate(t.startDate) ?? new Date(),
  endDate: toDate(t.endDate) ?? new Date(),
  location: t.location,
  tournamentLogo: t.logoUrl ? { url: t.logoUrl, storagePath: '' } : null,
  settings: {
    minRestTimeMinutes: 0,
    matchDurationMinutes: 0,
    allowSelfRegistration: false,
    requireApproval: false,
    gamesPerMatch: 3,
    pointsToWin: 21,
    mustWinBy: 2,
    maxPoints: 30,
  },
  createdBy: '',
  createdAt: new Date(0),
  updatedAt: new Date(0),
});

const orUndefined = <T>(value: T | null | undefined): T | undefined => (value === null ? undefined : value);

/** API Match -> SPA Match. The id is the opaque API match id; categoryId/levelId are informational for display. */
export const mapMatch = (m: ApiMatch): Match => ({
  id: m.id,
  tournamentId: m.tournamentId,
  categoryId: m.categoryId,
  levelId: orUndefined(m.levelId),
  stageId: m.stageId,
  round: m.round,
  matchNumber: m.matchNumber,
  bracketPosition: m.bracketPosition ?? { bracket: m.isLosersBracket ? 'losers' : 'winners', round: m.round, position: m.matchNumber },
  participant1Id: orUndefined(m.participant1Id),
  participant2Id: orUndefined(m.participant2Id),
  participant1Name: m.participant1Name ?? undefined,
  participant2Name: m.participant2Name ?? undefined,
  winnerId: orUndefined(m.winnerId),
  status: m.status,
  groupId: orUndefined(m.groupId),
  courtId: orUndefined(m.courtId),
  courtName: orUndefined(m.courtName),
  scheduledTime: toDate(m.scheduledTime),
  plannedStartAt: toDate(m.plannedStartAt),
  plannedEndAt: toDate(m.plannedEndAt),
  scheduleVersion: orUndefined(m.scheduleVersion),
  scheduleStatus: orUndefined(m.scheduleStatus),
  lockedTime: m.lockedTime,
  plannedCourtId: m.plannedCourtId ?? null,
  publishedAt: toDate(m.publishedAt),
  publishedBy: orUndefined(m.publishedBy),
  queuePosition: m.queuePosition ?? null,
  queuedAt: toDate(m.queuedAt),
  calledAt: toDate(m.calledAt),
  startedAt: toDate(m.startedAt),
  completedAt: toDate(m.completedAt),
  scores: (m.scores ?? []).map((g) => ({ gameNumber: g.gameNumber, score1: g.score1, score2: g.score2, isComplete: g.isComplete, ...(g.winnerId ? { winnerId: g.winnerId } : {}) })),
  scoringConfig: m.scoringConfig,
  nextMatchId: orUndefined(m.nextMatchId),
  nextMatchSlot: orUndefined(m.nextMatchSlot),
  isLosersBracket: m.isLosersBracket,
  loserNextMatchId: orUndefined(m.loserNextMatchId),
  loserNextMatchSlot: orUndefined(m.loserNextMatchSlot),
  corrected: m.corrected,
  correctionCount: m.correctionCount,
  outcome: orUndefined(m.outcome),
  categoryName: m.categoryName,
  score: m.score,
  bracketMatchId: m.bracketMatchId,
  version: m.version,
  resultRevision: m.resultRevision ?? null,
  lastSeq: m.lastSeq,
  createdAt: toDate(m.createdAt) ?? new Date(),
  updatedAt: toDate(m.updatedAt) ?? new Date(),
});

/**
 * Public tournament read model -> SPA Tournament, for the shared public shells (header, branding, sponsors). Only
 * public fields are present: settings are display defaults and never drive behavior on a public page.
 */
export const mapPublicTournament = (t: Schema<'PublicTournament'>): Tournament => ({
  ...mapPublicTournamentSummary({
    id: t.id,
    slug: t.slug,
    name: t.name,
    status: t.status,
    startDate: t.startDate,
    endDate: t.endDate,
    location: t.location,
    logoUrl: t.logoUrl ?? null,
  }),
  description: t.description,
  sport: t.sport ?? undefined,
  format: t.format ?? 'single_elimination',
  sponsors: (t.sponsors ?? []).map((s, index) => ({
    id: `sponsor-${index}`,
    name: s.name,
    logoUrl: s.logoUrl,
    logoPath: '',
    website: s.website,
    displayOrder: s.displayOrder ?? index,
  })),
  updatedAt: toDate(t.lastPublishedAt) ?? new Date(0),
});
