// GET /bug-reports (platform admin): newest first from the BUGS index; screenshots are linked only on the detail.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { json, pageLimit, queryString } from '../../handler-support';
import { bugReportToApi, type BugReportRecord } from '../../workspace/bug-reports';
import { withoutKeys } from '../../workspace/common';
import { offsetPage } from '../../workspace/orgs';

export default defineHandler('listBugReports', async (ctx) => {
  const items = await ctx.deps.table.queryAll({
    IndexName: 'GSI2',
    KeyConditionExpression: 'GSI2PK = :pk',
    ExpressionAttributeValues: { ':pk': 'BUGS' },
    ScanIndexForward: false,
  });
  const page = offsetPage(items.map((i) => withoutKeys(i) as unknown as BugReportRecord), queryString(ctx, 'cursor'), pageLimit(ctx));
  const result: Schema<'BugReportPage'> = { items: page.items.map((r) => bugReportToApi(r, null)), nextCursor: page.nextCursor };
  return json(200, result);
});
