// ============================================
// CourtMastr v2 - Core Type Definitions
// ============================================

export type {
  Brand,
  TournamentId,
  CategoryId,
  RegistrationId,
  MatchId,
  Result,
} from '@/types/advanced';

// Pure domain types and constants live in @courtmastr/domain (ADR-001 E4).
import type {
  GameScore,
  LevelEliminationFormat,
  LevelingMode,
  MatchStatus,
  QualifierCutMode,
  RankingPresetId,
  RankingProgressionMode,
  ScoringConfig,
} from '@courtmastr/domain';
export type {
  BadmintonMatchConfig,
  GameScore,
  LevelEliminationFormat,
  LevelingMode,
  MatchStatus,
  QualifierCutMode,
  RankingPresetId,
  RankingProgressionMode,
  ScoringConfig,
} from '@courtmastr/domain';
export { BADMINTON_CONFIG, SCORING_PRESETS } from '@courtmastr/domain';

// User Roles
export type UserRole = 'admin' | 'organizer' | 'scorekeeper' | 'player' | 'viewer';
export type VolunteerRole = 'checkin' | 'scorekeeper';

export interface VolunteerSession {
  tournamentId: string;
  role: VolunteerRole;
  sessionToken: string;
  pinRevision: number;
  expiresAtMs: number;
}

export interface TournamentVolunteerAccessEntry {
  enabled: boolean;
  pinRevision: number;
  maskedPin?: string;
  updatedBy?: string;
  updatedAt?: Date;
}

export interface TournamentVolunteerAccess {
  checkin?: TournamentVolunteerAccessEntry;
  scorekeeper?: TournamentVolunteerAccessEntry;
  /** 6-character tournament code volunteers type on the mobile PIN screen (shown as "SGP-4K7"). */
  joinCode?: string | null;
}

export interface User {
  id: string;
  email: string;
  displayName: string;
  phone?: string;
  role: UserRole;
  photoUrl?: string; // Add this
  isActive?: boolean;
  lastLoginAt?: Date;
  createdAt: Date;
  updatedAt: Date;
  activeOrgId?: string | null;
  /** Highest access from memberships; listed by the platform user directory only. */
  accessRole?: UserAccessRole;
  /** Orgs the access comes from; listed by the platform user directory only. */
  orgIds?: string[];
}

export type UserAccessRole = 'platform_admin' | 'club_admin' | 'organizer' | 'scorekeeper' | 'checkin' | 'player';

// Tournament Types
/** A league is a tournament record with kind 'league' (spec 05); absent means a tournament. */
export type TournamentKind = 'tournament' | 'league';
export type TournamentStatus = 'draft' | 'registration' | 'active' | 'completed' | 'cancelled';
export type TournamentFormat = 'single_elimination' | 'double_elimination' | 'round_robin' | 'pool_to_elimination';
export type TournamentLifecycleState =
  | 'DRAFT'
  | 'REG_OPEN'
  | 'REG_CLOSED'
  | 'SEEDING'
  | 'BRACKET_GENERATED'
  | 'BRACKET_LOCKED'
  | 'LIVE'
  | 'COMPLETED';

export interface TournamentLogo {
  url: string;
  storagePath: string;
  uploadedAt?: Date;
}

export interface TournamentSponsor {
  id: string;
  name: string;
  logoUrl: string;
  logoPath: string;
  website?: string;
  displayOrder: number;
}

export type TournamentSponsorRecord = TournamentSponsor | string;

export interface Tournament {
  id: string;
  name: string;
  description?: string;
  sport?: string | null; // Multi-sport support
  format: TournamentFormat;
  kind?: TournamentKind;
  status: TournamentStatus;
  state?: TournamentLifecycleState;
  startDate: Date;
  endDate: Date;
  registrationDeadline?: Date;
  location?: string;
  maxParticipants?: number;
  settings: TournamentSettings;
  orgId?: string; // Links tournament to an organization
  venueId?: string; // Venue whose courts it uses (spec 03); unset until the first court read for older tournaments
  createdBy: string;
  organizerIds?: string[];
  tournamentLogo?: TournamentLogo | null;
  sponsors?: TournamentSponsorRecord[];
  volunteerAccess?: TournamentVolunteerAccess;
  slug?: string;
  publicSnapshot?: {
    pushedAt: Date;
    pushedBy: string;
    storageUrl: string;
  };
  createdAt: Date;
  updatedAt: Date;
}

// TBD schedule entry — placeholder match slot shown on public page before real matchups are known
export interface TbdScheduleEntry {
  id: string;
  categoryId: string;
  roundLabel: string;  // free text: "QF", "Semi Finals", "Pool Play", etc.
  startTime: string;   // "10:00 AM"
  endTime: string;     // "12:00 PM"
  court?: string;      // optional: "Court 1–2"
  createdAt: Date;
  createdBy: string;
}

// Public snapshot types — written by the API projector on admin push (public/t/{slug}/snapshot.json)
export interface TournamentSnapshot {
  meta: {
    tournamentId: string;
    slug: string;
    name: string;
    sport?: string;
    startDate: string;
    endDate: string;
    location?: string;
    logoUrl?: string;
    pushedAt: string;
    pushedBy: string;
  };
  categories: CategorySnapshot[];
}

export interface CategorySnapshot {
  id: string;
  name: string;
  format: string;
  schedule: MatchSnapshot[];
  pools: PoolSnapshot[];
  standings: PlayerStanding[];
  bracket?: BracketSnapshot;
}

export interface MatchSnapshot {
  id: string;
  time?: string;
  endTime?: string;
  court?: string;
  player1: string;
  player2: string;
  status: 'upcoming' | 'in_progress' | 'completed';
  score?: string;
  winnerId?: string; // Registration ID of the winner (never a display name)
  /** The winning side, resolved on the client from winnerId through the public participant list. */
  winnerSide?: 1 | 2;
  poolLabel?: string;
  round?: string;
  isTbd?: true;
  /** Bracket rounds only: the match number inside its round (1-based). */
  matchNumber?: number;
  /** Bracket rounds only: a BYE; the present side advances and the other side is empty. */
  bye?: true;
  /** In-play matches only: the side serving now, when the server can tell. */
  servingSide?: 'participant1' | 'participant2';
}

export interface PoolSnapshot {
  label: string;
  matches: MatchSnapshot[];
}

export interface PlayerStanding {
  rank: number;
  /** Set when the row is level with another row of its table on every tie-break: the rank they share ("=1"). */
  sharedRank?: number;
  name: string;
  /** The pool the row ranks in, when the category plays pools (#251). */
  poolLabel?: string;
  mp: number;        // match points
  wins: number;
  losses: number;
  setWins: number;
  setLosses: number;
  ptsFor: number;
  ptsAgainst: number;
  pointsDiff: number;
}

export interface BracketSnapshot {
  rounds: BracketRound[];
}

export interface BracketRound {
  label: string;
  matches: MatchSnapshot[];
}

export interface TournamentSettings {
  minRestTimeMinutes: number; // Minimum rest time between matches for same player
  matchDurationMinutes: number; // Estimated match duration for scheduling
  bufferMinutes?: number; // Buffer between planned matches
  allowSelfRegistration: boolean;
  requireApproval: boolean;
  allowSelfCheckIn?: boolean; // Signed-in players may check themselves in (PD-4); absent means on
  requireCheckIn?: boolean; // Players must be checked in today before they are called or put on a court (slice 2a); absent means off
  autoAssignEnabled?: boolean;
  autoStartEnabled?: boolean;
  autoReadyLeadMinutes?: number;
  emergencyScheduleBufferMinutes?: number;
  autoAssignDueWindowMinutes?: number;
  autoAssignHeldMatchIds?: string[]; // Matches on hold: auto-assign skips them until resumed
  // Scoring settings
  gamesPerMatch: number; // Best of 1, 3, or 5
  pointsToWin: number; // Points needed to win a game
  mustWinBy: number; // Win by margin
  maxPoints: number | null; // Max points cap (null = no cap)
  rankingPresetDefault?: RankingPresetId;
  progressionModeDefault?: RankingProgressionMode;
}

// Category Types
export type CategoryType = 'singles' | 'doubles' | 'mixed_doubles';
export type CategoryGender = 'men' | 'women' | 'mixed' | 'open';
export type AgeGroup = 'open' | 'u10' | 'u12' | 'u15' | 'u18' | 'u21' | 'senior' | '35+' | '45+' | '55+';
export type PoolPhase = 'pool' | 'elimination';
export type LevelingStatus = 'not_started' | 'configured' | 'generated';
export type PoolSeedingMethod = 'serpentine' | 'random_in_tiers' | 'fully_random';

export interface Category {
  id: string;
  tournamentId: string;
  name: string;
  type: CategoryType;
  gender: CategoryGender;
  ageGroup: AgeGroup;
  format: TournamentFormat;
  maxParticipants?: number;
  minParticipants?: number;
  minGamesGuaranteed?: number; // For round robin - minimum games each participant plays
  seedingEnabled: boolean;
  scoringOverrideEnabled?: boolean;
  scoringConfig?: {
    gamesPerMatch?: number;
    pointsToWin?: number;
    mustWinBy?: number;
    maxPoints?: number | null;
  } | null;
  eliminationScoringEnabled?: boolean;
  eliminationScoringConfig?: ScoringConfig | null;
  gamesPerMatch?: number;
  pointsToWin?: number;
  mustWinBy?: number;
  maxPoints?: number | null;
  status: 'setup' | 'registration' | 'active' | 'completed';
  stageId?: number | null;
  poolStageId?: number | null;
  eliminationStageId?: number | null;
  poolPhase?: PoolPhase | null;
  poolGroupCount?: number | null;
  poolQualifiersPerGroup?: number | null;
  poolQualifiedRegistrationIds?: string[];
  qualifierCount?: number | null;
  qualifierCutMode?: QualifierCutMode | null;
  teamsPerPool?: number | null;
  poolSeedingMethod?: PoolSeedingMethod | null;
  levelingEnabled?: boolean | null;
  levelingStatus?: LevelingStatus | null;
  recommendedLevelMode?: LevelingMode | null;
  selectedLevelMode?: LevelingMode | null;
  levelCount?: number | null;
  levelsVersion?: number | null;
  poolCompletedAt?: Date | null;
  rankingPresetOverride?: RankingPresetId | null;
  progressionModeOverride?: RankingProgressionMode | null;
  checkInOpen?: boolean; // true = check-in is open and accepting arrivals
  checkInClosedAt?: Date | null; // timestamp when check-in was closed
  createdAt: Date;
  updatedAt: Date;
}

export interface LevelDefinition {
  id: string;
  name: string;
  order: number;
  eliminationFormat: LevelEliminationFormat;
  participantCount: number;
  stageId?: number | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface LevelAssignment {
  id: string; // registrationId
  registrationId: string;
  levelId: string;
  levelName: string;
  sourceMode: LevelingMode;
  poolId?: string;
  poolLabel?: string;
  poolRank?: number;
  globalRank?: number;
  levelSeed?: number | null;
  overridden: boolean;
  overriddenBy?: string;
  overriddenAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface LevelGenerationConfig {
  mode: LevelingMode;
  levelCount: number;
  levelNames: string[];
  recommendedMode: LevelingMode;
  poolMappings?: Array<{
    poolId: string;
    rank1LevelId: string;
    rank2LevelId: string;
    rank3PlusLevelId: string;
  }>;
  globalBands?: number[];
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

// Predefined category templates
export const CATEGORY_TEMPLATES: Omit<Category, 'id' | 'tournamentId' | 'createdAt' | 'updatedAt' | 'status'>[] = [
  { name: "Men's Singles", type: 'singles', gender: 'men', ageGroup: 'open', format: 'single_elimination', seedingEnabled: true },
  { name: "Women's Singles", type: 'singles', gender: 'women', ageGroup: 'open', format: 'single_elimination', seedingEnabled: true },
  { name: "Men's Doubles", type: 'doubles', gender: 'men', ageGroup: 'open', format: 'single_elimination', seedingEnabled: true },
  { name: "Women's Doubles", type: 'doubles', gender: 'women', ageGroup: 'open', format: 'single_elimination', seedingEnabled: true },
  { name: "Mixed Doubles", type: 'mixed_doubles', gender: 'mixed', ageGroup: 'open', format: 'single_elimination', seedingEnabled: true },
];

// Age group display labels
export const AGE_GROUP_LABELS: Record<AgeGroup, string> = {
  'open': 'Open',
  'u10': 'Under 10',
  'u12': 'Under 12',
  'u15': 'Under 15',
  'u18': 'Under 18',
  'u21': 'Under 21',
  'senior': 'Senior',
  '35+': '35+',
  '45+': '45+',
  '55+': '55+',
};

// Format display labels
export const FORMAT_LABELS: Record<TournamentFormat, string> = {
  'single_elimination': 'Single Elimination',
  'double_elimination': 'Double Elimination',
  'round_robin': 'Round Robin',
  'pool_to_elimination': 'Pool Play to Elimination',
};

// Tournament status display labels
export const TOURNAMENT_STATUS_LABELS: Record<TournamentStatus, string> = {
  'draft': 'Draft',
  'registration': 'Registration Open',
  'active': 'Live',
  'completed': 'Completed',
  'cancelled': 'Cancelled',
};

// Category type display labels
export const CATEGORY_TYPE_LABELS: Record<CategoryType, string> = {
  'singles': 'Singles',
  'doubles': 'Doubles',
  'mixed_doubles': 'Mixed Doubles',
};

// Category gender display labels
export const CATEGORY_GENDER_LABELS: Record<CategoryGender, string> = {
  'men': "Men's",
  'women': "Women's",
  'mixed': 'Mixed',
  'open': 'Open',
};

// Player/Team Types
export interface Player {
  id: string;
  userId?: string; // Link to auth user if self-registered
  firstName: string;
  lastName: string;
  email?: string;
  phone?: string;
  skillLevel?: number; // 1-10 for seeding purposes
  createdAt: Date;
  updatedAt: Date;
}

export interface Team {
  id: string;
  name: string;
  players: Player[];
  createdAt: Date;
  updatedAt: Date;
}

// Registration Types
export interface DailyCheckIn {
  checkedInAt?: Date;
  source: 'admin' | 'kiosk' | 'volunteer' | 'self';
  presence?: Record<string, boolean>; // doubles: playerId → present on this day
}

export type RegistrationStatus = 'pending' | 'approved' | 'rejected' | 'withdrawn' | 'checked_in' | 'no_show';
export type PaymentStatus = 'unpaid' | 'paid' | 'partial' | 'refunded';

export interface Registration {
  id: string;
  tournamentId: string;
  categoryId: string;
  participantType: 'player' | 'team';
  playerId?: string;
  teamId?: string;
  partnerPlayerId?: string; // For doubles
  teamName?: string; // Display name for doubles teams
  status: RegistrationStatus;
  isCheckedIn?: boolean; // Fast-path check-in flag (set alongside status='checked_in')
  participantPresence?: Record<string, boolean>; // Per-player presence map used by self check-in kiosk
  checkInSource?: 'admin' | 'kiosk' | 'volunteer' | 'self'; // Origin of latest check-in transition
  checkedInAt?: Date; // Timestamp when registration became fully checked in
  dailyCheckIns?: Record<string, DailyCheckIn>; // key: "YYYY-MM-DD" in tournament local timezone (America/Chicago for v1)
  paymentStatus?: PaymentStatus; // Payment tracking
  paymentNote?: string; // e.g., "Paid via Venmo", "Cash collected"
  seed?: number;
  bibNumber?: number | null; // Bib number assigned to participant
  participantBibs?: Record<string, number>; // Person bibs by player id (slice 2a: bibs belong to people)
  registeredBy: string; // User ID who created the registration
  registeredAt: Date;
  createdAt?: Date;
  approvedAt?: Date;
  approvedBy?: string;
}

// Court Types
export type CourtStatus = 'available' | 'in_use' | 'maintenance';

export interface Court {
  id: string;
  tournamentId: string;
  name: string;
  number: number;
  status: CourtStatus;
  currentMatchId?: string;
  createdAt: Date;
  updatedAt: Date;
}

// Match Types

export interface Match {
  id: string;
  tournamentId: string;
  categoryId: string;
  levelId?: string;
  stageId?: string;
  round: number;
  matchNumber: number; // Position in bracket
  bracketPosition: BracketPosition;
  participant1Id?: string; // Registration ID
  participant2Id?: string; // Registration ID
  winnerId?: string; // Registration ID of winner
  status: MatchStatus;
  groupId?: string;         // pool / round-robin group identifier (from brackets-manager group_id)
  courtId?: string;
  scheduledTime?: Date;
  // Time-first scheduling fields (source-of-truth for player communication)
  plannedStartAt?: Date;
  plannedEndAt?: Date;
  scheduleVersion?: number;
  scheduleStatus?: 'draft' | 'published';
  lockedTime?: boolean;       // if true, re-schedule runs skip this match
  plannedCourtId?: string | null;
  publishedAt?: Date;
  publishedBy?: string;
  startedAt?: Date;
  completedAt?: Date;
  scores: GameScore[];
  scoringConfig?: ScoringConfig;
  nextMatchId?: string; // Where winner advances to
  nextMatchSlot?: 'participant1' | 'participant2'; // Which slot in next match
  // For double elimination
  isLosersBracket?: boolean;
  loserNextMatchId?: string; // Where loser goes (double elim)
  loserNextMatchSlot?: 'participant1' | 'participant2';
  // Score correction tracking
  corrected?: boolean; // Whether this match has been corrected
  correctionCount?: number; // How many times the score has been corrected
  /** How a match with status walkover ended: no play (walkover) or a side stopped during play (retired). */
  outcome?: 'walkover' | 'retired';
  categoryName?: string;
  courtName?: string;
  score?: string;
  calledAt?: Date;
  /** Display names resolved server-side (staff Match projection). */
  participant1Name?: string;
  participant2Name?: string;
  /** brackets-manager numeric match id within its scope (informational, for bracket rendering). */
  bracketMatchId?: string;
  queuePosition?: number | null;
  queuedAt?: Date;
  /** Optimistic-concurrency version (the ETag); sent back as If-Match on commands. */
  version?: number;
  /** Current result revision (official results): sent as If-Match to correct or reset a final match. */
  resultRevision?: number | null;
  /** Sequence number of the last applied scoring event; the next point uses lastSeq + 1. */
  lastSeq?: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface BracketPosition {
  bracket: 'winners' | 'losers' | 'finals';
  round: number;
  position: number;
}

// Schedule Types
export interface ScheduleSlot {
  id: string;
  tournamentId: string;
  courtId: string;
  matchId?: string;
  startTime: Date;
  endTime: Date;
  status: 'available' | 'scheduled' | 'in_progress' | 'completed';
}

// Notification Types
export type NotificationType = 'match_ready' | 'match_next_up' | 'check_in_open' | 'match_completed' | 'schedule_change' | 'registration_approved' | 'announcement';

export interface Notification {
  id: string;
  userId: string;
  type: NotificationType;
  title: string;
  message: string;
  data?: Record<string, unknown>;
  read: boolean;
  createdAt: Date;
}

// Review Types
export type ReviewStatus = 'pending' | 'approved' | 'rejected';
export type ReviewSource = 'public' | 'authenticated';

export interface ReviewRecord {
  id: string;
  status: ReviewStatus;
  rating: number;
  quote: string;
  displayName: string;
  organization?: string;
  source: ReviewSource;
  submitterUserId?: string | null;
  submitterEmail?: string | null;
  tournamentId?: string;
  tournamentName?: string;
  isFeatured?: boolean;
  moderationNote?: string;
  moderatedByUserId?: string;
  moderatedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface SubmitReviewPayload {
  rating: number;
  quote: string;
  displayName: string;
  organization?: string;
  source?: ReviewSource;
  tournamentId?: string;
  tournamentName?: string;
}

export interface SubmitReviewResponse {
  success: boolean;
  reviewId: string;
  status: ReviewStatus;
}

// Audit Log Types
export type AuditAction =
  | 'score_submit'
  | 'score_edit'
  | 'match_complete'
  | 'check_in'
  | 'check_in_undo'
  | 'no_show_mark'
  | 'no_show_restore'
  | 'court_assign'
  | 'court_release'
  | 'tournament_state_change'
  | 'tournament_state_unlock'
  | 'tournament_reopen'
  | 'registration_approve'
  | 'registration_reject'
  | 'bracket_generate'
  | 'bracket_delete';

export type AuditEntityType = 'match' | 'registration' | 'court' | 'tournament' | 'bracket';

export interface AuditLog {
  id: string;
  tournamentId: string;
  actorId: string;
  actorName: string;
  actorRole: UserRole;
  action: AuditAction;
  entityType: AuditEntityType;
  entityId: string;
  entityName?: string;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  description: string;
  metadata?: Record<string, unknown>;
  createdAt: Date;
}

export interface AuditLogFilter {
  action?: AuditAction;
  entityType?: AuditEntityType;
  entityId?: string;
  actorId?: string;
  startDate?: Date;
  endDate?: Date;
  limit?: number;
}

export interface MatchEvent {
  id: string;
  type: 'court_assigned' | 'match_announced' | 'match_started' | 'match_completed' | 'match_delayed' | 'walkover' | string;
  title: string;
  description?: string;
  timestamp: Date;
}

// API Response Types
export interface ApiResponse<T> {
  success: boolean;
  data?: T;
  error?: string;
}

// Bracket Generation Types
export interface BracketGenerationRequest {
  tournamentId: string;
  categoryId: string;
  registrationIds: string[];
  format: TournamentFormat;
}

export interface ScheduleGenerationRequest {
  tournamentId: string;
  categoryIds: string[];
  courtIds: string[];
  startTime: Date;
  endTime: Date;
  minRestTimeMinutes: number;
  matchDurationMinutes: number;
}

// Re-export pool assignment types
export type {
  PoolTeam,
  PoolPlan,
  MinSeedOptions,
  PoolAssignmentResult,
  PoolAssignmentConfig,
  ByeDistributionMode,
  ByePoolSelection,
  ShuffledSerpentineOptions,
  RngState,
} from '@courtmastr/domain';

// ============================================
// Global Player Identity
// ============================================

export interface PlayerStats {
  wins: number;
  losses: number;
  gamesPlayed: number;
  tournamentsPlayed: number;
}

export interface PlayerSportStats {
  [categoryType: string]: PlayerStats; // 'singles' | 'doubles' | 'mixed'
}

export type PlayerIdentityStatus = 'active' | 'merged' | 'pending_merge';

export type MergeRequestStatus = 'pending' | 'approved' | 'rejected' | 'completed';
export type MergeRequestRole = 'player' | 'organizer' | 'admin';

export interface GlobalPlayer {
  id: string;
  firstName: string;
  lastName: string;
  email?: string | null;
  emailNormalized?: string | null;
  phone?: string | null;
  skillLevel?: number | null;
  userId?: string | null;
  isActive: boolean;
  isVerified: boolean;
  identityStatus: PlayerIdentityStatus;
  mergedIntoPlayerId?: string | null;
  createdAt: Date;
  updatedAt: Date;
  stats: {
    [sport: string]: PlayerSportStats | PlayerStats;
    overall: PlayerStats;
  };
}

export interface MergeRequest {
  id: string;
  sourcePlayerId: string;
  targetPlayerId: string;
  requestedBy: string;
  requestedByRole: MergeRequestRole;
  status: MergeRequestStatus;
  reason?: string | null;
  reviewedBy?: string | null;
  reviewedAt?: Date | null;
  completedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
  conflictingUserIds?: boolean;
  conflictOverrideConfirmed?: boolean;
}

// ============================================
// Organizations
// ============================================

export type OrgMemberRole = 'admin' | 'organizer';

export interface OrgSponsor {
  id: string;
  name: string;
  logoUrl: string;
  logoPath: string;
  website?: string;
  displayOrder: number;
}

export interface Organization {
  id: string;
  name: string;
  slug: string;
  logoUrl?: string | null;
  bannerUrl?: string | null;
  contactEmail?: string | null;
  timezone?: string | null;
  about?: string | null;
  website?: string | null;
  city?: string | null;
  foundedYear?: number | null;
  socialLinks?: {
    instagram?: string | null;
    facebook?: string | null;
    youtube?: string | null;
    twitter?: string | null;
  } | null;
  sponsors?: OrgSponsor[];
  suspended?: boolean;
  suspendedAt?: Date;
  suspendedBy?: string;
  /** Paid features (platform admins only): live push to phones and web, free venue displays per tournament, partner API keys. */
  entitlements?: { liveScores: boolean; freeDisplayLimit: number; partnerApi: boolean };
  createdAt: Date;
  updatedAt: Date;
}

export interface OrganizationMember {
  uid: string;
  role: OrgMemberRole;
  joinedAt: Date;
  displayName?: string;
  /** Org admins and platform admins only. */
  email?: string;
  isPlatformAdmin?: boolean;
}

// ============================================
// Player Match History
// ============================================

export interface MatchHistoryEntry {
  matchId: string;
  /** Singles: opponent name. Doubles: "Partner A / Partner B" */
  opponentName: string;
  /** Doubles only: this player's partner's full name */
  partnerName?: string;
  scores: GameScore[];
  result: 'win' | 'loss' | 'walkover';
  completedAt?: Date;
  categoryType: CategoryType;
}

export interface TournamentHistoryEntry {
  tournamentId: string;
  tournamentName: string;
  startDate: Date;
  sport?: string | null;
  categoryId: string;
  categoryName: string;
  categoryType: CategoryType;
  registrationId: string;
  matches: MatchHistoryEntry[];
}
