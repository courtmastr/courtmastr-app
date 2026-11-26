// Org items (ORG#o / PROFILE). Only reads plus a create used by fixtures and the seed; the org routes are E5.
import { gsiKeys, keys } from '../keys';
import type { Item, Table } from '../table';
import { transaction } from '../transaction';
import { errors } from '../../http/problem';

export interface OrgRecord {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
}

const toOrg = (item: Item): OrgRecord => ({ id: item.id as string, name: item.name as string, slug: item.slug as string });

export class OrgRepository {
  constructor(private readonly table: Table) {}

  async get(orgId: string): Promise<OrgRecord | null> {
    const item = await this.table.get(keys.org(orgId));
    return item ? toOrg(item) : null;
  }

  async getMany(orgIds: readonly string[]): Promise<Map<string, OrgRecord>> {
    if (orgIds.length === 0) return new Map();
    const items = await this.table.batchGet(orgIds.map((o) => keys.org(o)));
    return new Map(items.map((item) => [item.id as string, toOrg(item)]));
  }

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
}
