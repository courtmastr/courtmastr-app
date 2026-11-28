// Announcements (E5): TOURN#t / ANN#id, ordered by `order` in memory (DDB section 1). Server-set order and
// timestamps; the public projector (E7) publishes the active ones.
import type { Schema } from '@courtmastr/api-types';
import type { RequestContext } from '../context';
import { keys } from '../data/keys';
import { errors } from '../http/problem';
import { withoutKeys } from './common';

export interface AnnouncementRecord {
  readonly id: string;
  readonly tournamentId: string;
  readonly text: string;
  readonly order: number;
  readonly isActive: boolean;
  readonly createdBy?: string;
  readonly ver: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export const announcementNotFound = (): Error => errors.notFound('ANNOUNCEMENT_NOT_FOUND', 'Announcement not found.');

export const listAnnouncementRecords = async (ctx: RequestContext, tournamentId: string): Promise<AnnouncementRecord[]> => {
  const items = await ctx.deps.table.queryAll({
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
    ExpressionAttributeValues: { ':pk': keys.tournamentPartition(tournamentId), ':prefix': keys.announcementPrefix },
    ConsistentRead: true,
  });
  return items.map((i) => withoutKeys(i) as unknown as AnnouncementRecord).sort((a, b) => a.order - b.order || a.createdAt.localeCompare(b.createdAt));
};

export const getAnnouncement = async (ctx: RequestContext, tournamentId: string, id: string): Promise<AnnouncementRecord | null> => {
  const item = await ctx.deps.table.get(keys.announcement(tournamentId, id), { consistent: true });
  return item ? (withoutKeys(item) as unknown as AnnouncementRecord) : null;
};

export const announcementToApi = (a: AnnouncementRecord): Schema<'Announcement'> => ({
  id: a.id,
  tournamentId: a.tournamentId,
  text: a.text,
  order: a.order,
  isActive: a.isActive,
  createdAt: a.createdAt,
  updatedAt: a.updatedAt,
});
