// Venues (slice 3): VENUE#v/META, the org (or legacy tournament) listing ORG#o/VENUE#v, and the use items
// VENUE#v/USE#t that route court and ledger stream events to every tournament playing at the venue.
import { keys } from '../keys';
import type { Item, Table } from '../table';

export interface VenueRecord {
  readonly id: string;
  /** Absent for the venue of an org-less legacy tournament. */
  readonly orgId?: string;
  readonly name: string;
  readonly timezone?: string;
  readonly address?: string;
  readonly ver: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

const prefixed = async (table: Table, partition: string, prefix: string): Promise<Item[]> =>
  table.queryAll({ KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)', ExpressionAttributeValues: { ':pk': partition, ':prefix': prefix }, ConsistentRead: true });

const PK_PATTERN = /^VENUE#([A-Za-z0-9_-]{1,64})$/;
/** The venue id of a venue-partition key, or null. */
export const venueIdOfPk = (pk: string): string | null => PK_PATTERN.exec(pk)?.[1] ?? null;

export class VenueRepository {
  constructor(private readonly table: Table) {}

  async get(venueId: string): Promise<VenueRecord | null> {
    const item = await this.table.get(keys.venue(venueId), { consistent: true });
    if (!item) return null;
    const { PK: _pk, SK: _sk, type: _type, ...rest } = item;
    return rest as unknown as VenueRecord;
  }

  /** Ids of the tournaments using the venue. */
  async tournamentIds(venueId: string): Promise<string[]> {
    return (await prefixed(this.table, keys.venuePartition(venueId), keys.venueUsePrefix)).map((item) => String(item.tournamentId));
  }
}
