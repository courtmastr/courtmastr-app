// Server-owned membership items: TOURN#t / MEMBER#u and ORG#o / MEMBER#u (DDB section 1, AP3, AP17, AP23).
// These are the only source of tournament and org authority; nothing client-writable grants access (SEC-02).
import { errors } from '../../http/problem';
import { ID_PATTERN, gsiKeys, keys, lastSegment } from '../keys';
import type { Item, Table } from '../table';
import { transaction } from '../transaction';

export type TournamentMemberRole = 'organizer' | 'scorekeeper' | 'checkin';
export type OrgMemberRole = 'admin' | 'organizer';

export interface TournamentMembership {
  readonly tournamentId: string;
  readonly userId: string;
  readonly role: TournamentMemberRole;
  readonly isOwner: boolean;
  readonly addedBy?: string;
  readonly addedAt: string;
  readonly ver: number;
}

export interface OrgMembership {
  readonly orgId: string;
  readonly userId: string;
  readonly role: OrgMemberRole;
  readonly joinedAt?: string;
  readonly addedBy?: string;
}

export const toTournamentMembership = (item: Item): TournamentMembership => ({
  tournamentId: item.tournamentId as string,
  userId: item.userId as string,
  role: item.role as TournamentMemberRole,
  isOwner: item.isOwner === true,
  addedBy: item.addedBy as string | undefined,
  addedAt: item.createdAt as string,
  ver: (item.ver as number | undefined) ?? 1,
});

export const toOrgMembership = (item: Item): OrgMembership => ({
  orgId: item.orgId as string,
  userId: item.userId as string,
  role: item.role as OrgMemberRole,
  joinedAt: item.createdAt as string | undefined,
  addedBy: item.addedBy as string | undefined,
});

export const orgMemberItem = (input: { orgId: string; userId: string; role: OrgMemberRole; addedBy: string; now: string }): Item => ({
  ...keys.orgMember(input.orgId, input.userId),
  ...gsiKeys.orgMemberByUser(input.userId, input.orgId),
  type: 'OrgMember',
  orgId: input.orgId,
  userId: input.userId,
  role: input.role,
  addedBy: input.addedBy,
  ver: 1,
  createdAt: input.now,
  updatedAt: input.now,
});

export const tournamentMemberItem = (input: {
  tournamentId: string;
  userId: string;
  role: TournamentMemberRole;
  isOwner: boolean;
  addedBy: string;
  now: string;
}): Item => ({
  ...keys.tournamentMember(input.tournamentId, input.userId),
  ...gsiKeys.tournamentMemberByUser(input.userId, input.now, input.tournamentId),
  type: 'TournamentMember',
  tournamentId: input.tournamentId,
  userId: input.userId,
  role: input.role,
  isOwner: input.role === 'organizer' && input.isOwner,
  addedBy: input.addedBy,
  ver: 1,
  createdAt: input.now,
  updatedAt: input.now,
});

/** Opaque cursor over the MEMBER# range of one tournament; decoding re-validates it so it cannot address other keys. */
const encodeCursor = (lastKey: Record<string, unknown>): string => Buffer.from(JSON.stringify({ sk: lastKey.SK })).toString('base64url');

const decodeCursor = (cursor: string): string => {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { sk?: unknown };
    if (typeof parsed.sk === 'string' && parsed.sk.startsWith(keys.memberPrefix) && ID_PATTERN.test(parsed.sk.slice(keys.memberPrefix.length))) return parsed.sk;
  } catch {
    // fall through to the 400 below
  }
  throw errors.badRequest('INVALID_CURSOR', 'The cursor is not valid for this list.', [{ pointer: 'cursor', code: 'invalid' }]);
};

export class MembershipRepository {
  constructor(private readonly table: Table) {}

  async getTournamentMember(tournamentId: string, userId: string, options: { consistent?: boolean } = {}): Promise<TournamentMembership | null> {
    const item = await this.table.get(keys.tournamentMember(tournamentId, userId), options);
    return item ? toTournamentMembership(item) : null;
  }

  async getOrgMember(orgId: string, userId: string, options: { consistent?: boolean } = {}): Promise<OrgMembership | null> {
    const item = await this.table.get(keys.orgMember(orgId, userId), options);
    return item ? toOrgMembership(item) : null;
  }

  async listOrgMembers(orgId: string, page: { limit: number; cursor?: string }): Promise<{ items: OrgMembership[]; nextCursor: string | null }> {
    const result = await this.table.query({
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
      ExpressionAttributeValues: { ':pk': keys.orgPartition(orgId), ':prefix': keys.memberPrefix },
      Limit: page.limit,
      ExclusiveStartKey: page.cursor ? { PK: keys.orgPartition(orgId), SK: decodeCursor(page.cursor) } : undefined,
      ConsistentRead: true,
    });
    return { items: result.items.map(toOrgMembership), nextCursor: result.lastKey ? encodeCursor(result.lastKey) : null };
  }

  async listTournamentMembers(
    tournamentId: string,
    page: { limit: number; cursor?: string },
  ): Promise<{ items: TournamentMembership[]; nextCursor: string | null }> {
    const result = await this.table.query({
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
      ExpressionAttributeValues: { ':pk': keys.tournamentPartition(tournamentId), ':prefix': keys.memberPrefix },
      Limit: page.limit,
      ExclusiveStartKey: page.cursor ? { PK: keys.tournamentPartition(tournamentId), SK: decodeCursor(page.cursor) } : undefined,
      ConsistentRead: true,
    });
    return { items: result.items.map(toTournamentMembership), nextCursor: result.lastKey ? encodeCursor(result.lastKey) : null };
  }

  /** All members of a tournament (bounded: a handful of staff), strongly consistent. */
  async allTournamentMembers(tournamentId: string): Promise<TournamentMembership[]> {
    const items = await this.table.queryAll({
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
      ExpressionAttributeValues: { ':pk': keys.tournamentPartition(tournamentId), ':prefix': keys.memberPrefix },
      ConsistentRead: true,
    });
    return items.map(toTournamentMembership);
  }

  /** AP3: tournaments where the user is staff, with the role per tournament. */
  async tournamentsOfUser(userId: string): Promise<TournamentMembership[]> {
    const items = await this.table.queryAll({
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk AND begins_with(GSI1SK, :prefix)',
      ExpressionAttributeValues: { ':pk': gsiKeys.userPartition(userId), ':prefix': 'TOURN#' },
    });
    return items.map(toTournamentMembership);
  }

  /** AP17b: orgs where the user is a member. */
  async orgsOfUser(userId: string): Promise<OrgMembership[]> {
    const items = await this.table.queryAll({
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk AND begins_with(GSI1SK, :prefix)',
      ExpressionAttributeValues: { ':pk': gsiKeys.userPartition(userId), ':prefix': 'ORG#' },
    });
    return items.map(toOrgMembership);
  }

  /**
   * Bootstrap write of an org membership (the org's first admin, test fixtures, the dev org bootstrap), keeping the
   * org's adminCount in step. An existing membership is left as it is. Everything else goes through the org member
   * routes (addOrgMember and friends).
   */
  async putOrgMember(input: { orgId: string; userId: string; role: OrgMemberRole; addedBy: string; now: string }): Promise<void> {
    const tx = transaction(this.table).put(orgMemberItem(input), { condition: 'attribute_not_exists(PK)' }, () => new MemberExists());
    if (input.role === 'admin') {
      tx.update(keys.org(input.orgId), 'ADD adminCount :one', { condition: 'attribute_exists(PK)', values: { ':one': 1 } }, () =>
        errors.notFound('ORG_NOT_FOUND', 'The org does not exist.'),
      );
    }
    try {
      await tx.commit();
    } catch (err) {
      if (!(err instanceof MemberExists)) throw err;
    }
  }
}

class MemberExists extends Error {}

export const memberUserId = (sk: string): string => lastSegment(sk);
