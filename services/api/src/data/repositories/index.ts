import type { Table } from '../table';
import { MembershipRepository } from './memberships';
import { OrgRepository } from './orgs';
import { TournamentRepository } from './tournaments';
import { UserRepository } from './users';

export interface Repositories {
  readonly users: UserRepository;
  readonly tournaments: TournamentRepository;
  readonly memberships: MembershipRepository;
  readonly orgs: OrgRepository;
}

export const createRepositories = (table: Table): Repositories => ({
  users: new UserRepository(table),
  tournaments: new TournamentRepository(table),
  memberships: new MembershipRepository(table),
  orgs: new OrgRepository(table),
});

export { MembershipRepository, OrgRepository, TournamentRepository, UserRepository };
export type { OrgMembership, OrgMemberRole, TournamentMembership, TournamentMemberRole } from './memberships';
export { newTournamentRecord } from './tournaments';
export type { TournamentRecord, TournamentStatus } from './tournaments';
export type { UserProfile, UserRecord } from './users';
