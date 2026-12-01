import type { Table } from '../table';
import { MembershipRepository } from './memberships';
import { OrgRepository } from './orgs';
import { TournamentRepository } from './tournaments';
import { UserRepository } from './users';
import { VenueRepository } from './venues';
import { VolunteerRepository } from './volunteer';
import { CategoryRepository, CourtRepository, LevelRepository, PlayerRepository, RegistrationRepository } from './workspace';

export interface Repositories {
  readonly users: UserRepository;
  readonly tournaments: TournamentRepository;
  readonly memberships: MembershipRepository;
  readonly orgs: OrgRepository;
  readonly volunteer: VolunteerRepository;
  readonly categories: CategoryRepository;
  readonly courts: CourtRepository;
  readonly players: PlayerRepository;
  readonly registrations: RegistrationRepository;
  readonly levels: LevelRepository;
  readonly venues: VenueRepository;
}

export const createRepositories = (table: Table): Repositories => ({
  users: new UserRepository(table),
  tournaments: new TournamentRepository(table),
  memberships: new MembershipRepository(table),
  orgs: new OrgRepository(table),
  volunteer: new VolunteerRepository(table),
  categories: new CategoryRepository(table),
  courts: new CourtRepository(table),
  players: new PlayerRepository(table),
  registrations: new RegistrationRepository(table),
  levels: new LevelRepository(table),
  venues: new VenueRepository(table),
});

export { MembershipRepository, OrgRepository, TournamentRepository, UserRepository, VenueRepository, VolunteerRepository };
export { venueIdOfPk, type VenueRecord } from './venues';
export type { OrgRecord } from './orgs';
export type { VolunteerRole, VolunteerSecretRecord, VolunteerSessionRecord } from './volunteer';
export type { OrgMembership, OrgMemberRole, TournamentMembership, TournamentMemberRole } from './memberships';
export { newTournamentRecord } from './tournaments';
export type { TournamentRecord, TournamentStatus } from './tournaments';
export type { UserProfile, UserRecord } from './users';
export { CategoryRepository, CourtRepository, LevelRepository, PlayerRepository, RegistrationRepository } from './workspace';
export type {
  CategoryBracketFields,
  CategoryRecord,
  CourtCurrentMatch,
  CourtOnDeck,
  CourtRecord,
  LevelAssignmentRecord,
  LevelConfigRecord,
  LevelRecord,
  RegistrationRecord,
  TournamentPlayerContact,
  TournamentPlayerRecord,
} from './workspace';
