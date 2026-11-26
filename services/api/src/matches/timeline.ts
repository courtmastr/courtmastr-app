// Match timeline (GET /matches/{m}/events): the match's audit entries (every command writes one in its transaction,
// COR-08), oldest first. Point events are not audited one by one; the score itself is on the match.
import type { Schema } from '@courtmastr/api-types';
import type { RequestContext } from '../context';
import { keys } from '../data/keys';
import { loadMatchState } from './support';

export const listMatchEvents = async (ctx: RequestContext, tournamentId: string, matchId: string): Promise<Schema<'MatchEvent'>[]> => {
  await loadMatchState(ctx.deps.table, tournamentId, matchId);
  const items = await ctx.deps.table.queryAll({
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
    FilterExpression: 'entityId = :m',
    ExpressionAttributeValues: { ':pk': keys.tournamentLogPartition(tournamentId), ':prefix': keys.auditPrefix, ':m': matchId },
    ConsistentRead: true,
  });
  return items.map((item) => ({
    id: String(item.id),
    type: String(item.action).replace(/^match\./, ''),
    title: String(item.description),
    timestamp: String(item.createdAt),
  }));
};
