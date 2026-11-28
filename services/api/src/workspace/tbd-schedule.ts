// TBD placeholder rows of the public schedule (DDB section 1): TOURN#t / TBD#<id>. Organizers add rows for rounds
// whose matches do not exist yet ("Semifinals, 15:00-15:30, Court 2"); the projector publishes them as isTbd rows.
import type { Schema } from '@courtmastr/api-types';
import type { RequestContext } from '../context';
import { keys } from '../data/keys';
import { errors } from '../http/problem';
import { withoutKeys } from './common';

export interface TbdEntryRecord {
  readonly id: string;
  readonly tournamentId: string;
  readonly categoryId: string;
  readonly roundLabel: string;
  readonly startTime: string;
  readonly endTime: string;
  readonly court?: string;
  readonly createdAt: string;
  readonly createdBy?: string;
  readonly updatedAt: string;
  readonly ver: number;
}

/** A tournament has at most this many TBD rows (keeps the TOURN#t partition bounded, DDB rule 0.6). */
export const MAX_TBD_ENTRIES = 200;

export const tbdNotFound = (): Error => errors.notFound('TBD_ENTRY_NOT_FOUND', 'TBD schedule entry not found.');

export const listTbdEntries = async (ctx: RequestContext, tournamentId: string): Promise<TbdEntryRecord[]> => {
  const items = await ctx.deps.table.queryAll({
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
    ExpressionAttributeValues: { ':pk': keys.tournamentPartition(tournamentId), ':prefix': keys.tbdPrefix },
    ConsistentRead: true,
  });
  return items
    .map((i) => withoutKeys(i) as unknown as TbdEntryRecord)
    .sort((a, b) => a.startTime.localeCompare(b.startTime) || a.roundLabel.localeCompare(b.roundLabel) || a.id.localeCompare(b.id));
};

export const getTbdEntry = async (ctx: RequestContext, tournamentId: string, entryId: string): Promise<TbdEntryRecord | null> => {
  const item = await ctx.deps.table.get(keys.tbdEntry(tournamentId, entryId), { consistent: true });
  return item ? (withoutKeys(item) as unknown as TbdEntryRecord) : null;
};

export const tbdToApi = (e: TbdEntryRecord): Schema<'TbdScheduleEntry'> => ({
  id: e.id,
  categoryId: e.categoryId,
  roundLabel: e.roundLabel,
  startTime: e.startTime,
  endTime: e.endTime,
  ...(e.court ? { court: e.court } : {}),
  createdAt: e.createdAt,
  ...(e.createdBy && /^[A-Za-z0-9_-]{1,64}$/.test(e.createdBy) ? { createdBy: e.createdBy } : {}),
});
