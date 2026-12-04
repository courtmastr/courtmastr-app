// Org items (ORG#o / PROFILE) and the org membership commands (ORG#o / MEMBER#u).
//
// PROFILE carries `adminCount` (server-internal, never serialized). Adding, promoting, demoting and removing org
// admins move it in the same transaction under a `> 1` condition, so "the last org admin cannot be demoted or
// removed" holds even when two changes race. Org routes other than membership are E5.
import { errors } from '../../http/problem';
import { gsiKeys, keys } from '../keys';
import type { Item, Table } from '../table';
import { transaction, type Transaction } from '../transaction';
import { orgMemberItem, toOrgMembership, type OrgMemberRole, type OrgMembership } from './memberships';
import { orgAuditItem, type ScopedAuditInput } from './tournaments';

export interface OrgRecord {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly adminCount: number;
  /** Suspended by a platform admin: the org and its tournaments are read-only (authorize.ts). */
  readonly suspended: boolean;
}

const toOrg = (item: Item): OrgRecord => ({
  id: item.id as string,
  name: item.name as string,
  slug: item.slug as string,
  adminCount: (item.adminCount as number | undefined) ?? 0,
  suspended: item.suspended === true,
});

type Decorate = (tx: Transaction) => void;

const lastAdmin = (): Error => errors.conflict('LAST_ORG_ADMIN', 'The last org admin cannot be demoted or removed. Promote another admin first.');
const orgNotFound = (): Error => errors.notFound('ORG_NOT_FOUND', 'Organization not found.');

export class OrgRepository {
  constructor(private readonly table: Table) {}

  async get(orgId: string, options: { consistent?: boolean } = {}): Promise<OrgRecord | null> {
    const item = await this.table.get(keys.org(orgId), options);
    return item ? toOrg(item) : null;
  }

  async getMany(orgIds: readonly string[]): Promise<Map<string, OrgRecord>> {
    if (orgIds.length === 0) return new Map();
    const items = await this.table.batchGet(orgIds.map((o) => keys.org(o)));
    return new Map(items.map((item) => [item.id as string, toOrg(item)]));
  }

  /** Org + slug claim. The first admin is added with MembershipRepository.putOrgMember (bootstrap) until createOrganization (E5). */
  async create(input: { id: string; name: string; slug: string; createdBy: string; now: string }): Promise<void> {
    await transaction(this.table)
      .put(
        {
          ...keys.org(input.id),
          ...gsiKeys.orgList(input.now, input.id),
          type: 'Org',
          id: input.id,
          name: input.name,
          slug: input.slug,
          createdBy: input.createdBy,
          adminCount: 0,
          ver: 1,
          createdAt: input.now,
          updatedAt: input.now,
        },
        { condition: 'attribute_not_exists(PK)' },
        () => errors.conflict('ORG_EXISTS', 'The org already exists.'),
      )
      .put(
        { ...keys.orgSlug(input.slug), type: 'OrgSlugClaim', orgId: input.id, createdAt: input.now },
        { condition: 'attribute_not_exists(PK)' },
        () => errors.conflict('SLUG_TAKEN', 'The org slug is taken.'),
      )
      .commit();
  }

  /** addOrgMember: org exists, user exists, not yet a member, adminCount in step, audit entry. */
  async addMember(
    input: { orgId: string; userId: string; role: OrgMemberRole; addedBy: string; now: string },
    audit: ScopedAuditInput,
    decorate?: Decorate,
  ): Promise<OrgMembership> {
    const item = orgMemberItem(input);
    const tx = transaction(this.table);
    if (input.role === 'admin') tx.update(keys.org(input.orgId), 'ADD adminCount :one', { condition: 'attribute_exists(PK)', values: { ':one': 1 } }, orgNotFound);
    else tx.conditionCheck(keys.org(input.orgId), { condition: 'attribute_exists(PK)' }, orgNotFound);
    tx.conditionCheck(keys.user(input.userId), { condition: 'attribute_exists(PK)' }, () => errors.notFound('USER_NOT_FOUND', 'No user with this id.'));
    tx.put(item, { condition: 'attribute_not_exists(PK)' }, () => errors.conflict('MEMBER_EXISTS', 'The user is already a member of this org.'));
    tx.put(orgAuditItem(input.orgId, audit));
    decorate?.(tx);
    await tx.commit();
    return toOrgMembership(item);
  }

  /** updateOrgMember: role change conditioned on the role that was read; demoting an admin needs another admin. */
  async changeMemberRole(current: OrgMembership, role: OrgMemberRole, now: string, audit: ScopedAuditInput): Promise<OrgMembership> {
    const tx = transaction(this.table).update(
      keys.orgMember(current.orgId, current.userId),
      'SET #role = :role, updatedAt = :now ADD ver :one',
      { condition: '#role = :current', names: { '#role': 'role' }, values: { ':role': role, ':current': current.role, ':now': now, ':one': 1 } },
      () => errors.conflict('MEMBER_CHANGED', 'The membership changed concurrently; reload and retry.'),
    );
    if (current.role === 'admin' && role !== 'admin') {
      tx.update(keys.org(current.orgId), 'ADD adminCount :minus', { condition: 'adminCount > :one', values: { ':minus': -1, ':one': 1 } }, lastAdmin);
    } else if (current.role !== 'admin' && role === 'admin') {
      tx.update(keys.org(current.orgId), 'ADD adminCount :one', { condition: 'attribute_exists(PK)', values: { ':one': 1 } }, orgNotFound);
    }
    tx.put(orgAuditItem(current.orgId, audit));
    await tx.commit();
    return { ...current, role };
  }

  /** removeOrgMember (or leave): the last org admin cannot go. */
  async removeMember(current: OrgMembership, audit: ScopedAuditInput): Promise<void> {
    const tx = transaction(this.table).delete(
      keys.orgMember(current.orgId, current.userId),
      { condition: '#role = :role', names: { '#role': 'role' }, values: { ':role': current.role } },
      () => errors.conflict('MEMBER_CHANGED', 'The membership changed concurrently; reload and retry.'),
    );
    if (current.role === 'admin') {
      tx.update(keys.org(current.orgId), 'ADD adminCount :minus', { condition: 'adminCount > :one', values: { ':minus': -1, ':one': 1 } }, lastAdmin);
    }
    tx.put(orgAuditItem(current.orgId, audit));
    await tx.commit();
  }
}
