// GET /merge-requests: platform admins see every request (AP19, per status); everyone else sees the requests they
// filed (USER#u / MERGEREQ# links). Newest first.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { gsiKeys, keys } from '../../data/keys';
import { callerUserId, json, pageLimit, queryString } from '../../handler-support';
import { isPlatformAdmin } from '../../workspace/access';
import { withoutKeys } from '../../workspace/common';
import { MERGE_STATUSES, mergeRequestToApi, type MergeRequestRecord, type MergeStatus } from '../../workspace/merge-requests';
import { offsetPage } from '../../workspace/orgs';

export default defineHandler('listMergeRequests', async (ctx) => {
  const status = queryString(ctx, 'status') as Schema<'MergeRequestStatus'> | undefined;
  // `approved` includes requests whose execution is under way (shown as approved).
  const statuses: MergeStatus[] = status ? (status === 'approved' ? ['approved', 'executing'] : [status]) : [...MERGE_STATUSES];
  let records: MergeRequestRecord[];
  if (isPlatformAdmin(ctx)) {
    const pages = await Promise.all(
      statuses.map((s) =>
        ctx.deps.table.queryAll({
          IndexName: 'GSI2',
          KeyConditionExpression: 'GSI2PK = :pk',
          ExpressionAttributeValues: { ':pk': gsiKeys.mergeRequestByStatus(s, '1970-01-01T00:00:00.000Z', 'x').GSI2PK },
          ScanIndexForward: false,
        }),
      ),
    );
    records = pages.flat().map((item) => withoutKeys(item) as unknown as MergeRequestRecord);
  } else {
    const userId = callerUserId(ctx);
    const links = await ctx.deps.table.queryAll({
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
      ExpressionAttributeValues: { ':pk': `USER#${userId}`, ':prefix': keys.userMergeRequestPrefix },
    });
    const items = await ctx.deps.table.batchGet(links.map((l) => keys.mergeRequest(String(l.mergeRequestId))));
    records = items.map((item) => withoutKeys(item) as unknown as MergeRequestRecord).filter((m) => m.requestedBy === userId && statuses.includes(m.status));
  }
  records.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  const page = offsetPage(records, queryString(ctx, 'cursor'), pageLimit(ctx));
  const result: Schema<'MergeRequestPage'> = { items: page.items.map(mergeRequestToApi), nextCursor: page.nextCursor };
  return json(200, result);
});
