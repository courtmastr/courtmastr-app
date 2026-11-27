// Match lists (GET /matches, GET /categories/{c}/matches). MatchStates live in the tournament's bracket partition
// (DDB 4.1), so a list is one strongly consistent Query, narrowed to a category's scopes when one is given; the
// court queue (AP10) is read from its sparse GSI2 partition in queue order.
import type { Schema } from '@courtmastr/api-types';
import type { RequestContext } from '../context';
import { scopeOf } from '../data/bracket/scope';
import { gsiKeys, id, keys } from '../data/keys';
import { offsetPage } from '../views/workspace';
import { fromMatchStateItem, isQueued, matchToApi, type MatchStateRecord } from './match-state';

export interface MatchFilters {
  readonly categoryId?: string;
  readonly levelId?: string;
  readonly courtId?: string;
  readonly status?: readonly string[];
  readonly queued?: boolean;
  readonly registrationId?: string;
  readonly updatedSince?: string;
}

const byScopeThenOrder = (a: MatchStateRecord, b: MatchStateRecord): number =>
  a.scope === b.scope ? a.queueOrder - b.queueOrder || a.bracketMatchId.localeCompare(b.bracketMatchId) : a.scope.localeCompare(b.scope);

export const listMatchStates = async (ctx: RequestContext, tournamentId: string, filters: MatchFilters): Promise<MatchStateRecord[]> => {
  let states: MatchStateRecord[];
  if (filters.queued) {
    // The index key orders by queue position, then queuedAt: that is the queue order.
    const items = await ctx.deps.table.queryAll({
      IndexName: 'GSI2',
      KeyConditionExpression: 'GSI2PK = :pk',
      ExpressionAttributeValues: { ':pk': gsiKeys.queuePartition(tournamentId) },
    });
    states = items.map(fromMatchStateItem).filter(isQueued);
  } else {
    const prefix = filters.categoryId ? (filters.levelId ? `${scopeOf(filters.categoryId, filters.levelId)}#` : `S#${id(filters.categoryId)}#`) : 'S#';
    const items = await ctx.deps.table.queryAll({
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
      ExpressionAttributeValues: { ':pk': keys.bracketPartition(tournamentId), ':prefix': prefix },
      ConsistentRead: true,
    });
    states = items.filter((item) => item.type === 'MatchState').map(fromMatchStateItem).sort(byScopeThenOrder);
  }
  return states.filter(
    (ms) =>
      (filters.categoryId ? ms.categoryId === filters.categoryId : true) &&
      (filters.levelId ? ms.levelId === filters.levelId : true) &&
      (filters.courtId ? ms.courtId === filters.courtId : true) &&
      (filters.status && filters.status.length > 0 ? filters.status.includes(ms.status) : true) &&
      (filters.registrationId ? ms.participant1Id === filters.registrationId || ms.participant2Id === filters.registrationId : true) &&
      (filters.updatedSince ? Date.parse(ms.updatedAt) > Date.parse(filters.updatedSince) : true),
  );
};

export const matchPage = (states: readonly MatchStateRecord[], cursor: string | undefined, limit: number, names?: ReadonlyMap<string, string>): Schema<'MatchPage'> => {
  const page = offsetPage(states, cursor, limit);
  return { items: page.items.map((ms) => matchToApi(ms, { names })), nextCursor: page.nextCursor };
};
