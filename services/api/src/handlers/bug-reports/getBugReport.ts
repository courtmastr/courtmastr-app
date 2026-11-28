// GET /bug-reports/{bugReportId} (platform admin): with a five-minute presigned URL for the private screenshot.
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import { json } from '../../handler-support';
import { errors } from '../../http/problem';
import { bugReportToApi, type BugReportRecord } from '../../workspace/bug-reports';
import { withoutKeys } from '../../workspace/common';

export default defineHandler('getBugReport', async (ctx) => {
  const item = await ctx.deps.table.get(keys.bugReport(ctx.request.pathParams.bugReportId), { consistent: true });
  if (!item) throw errors.notFound('BUG_REPORT_NOT_FOUND', 'Bug report not found.');
  const record = withoutKeys(item) as unknown as BugReportRecord;
  const screenshotUrl = record.screenshotKey ? await ctx.deps.objects.presignGet(record.screenshotKey, 300) : null;
  return json(200, bugReportToApi(record, screenshotUrl));
});
