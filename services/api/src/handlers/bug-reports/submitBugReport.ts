// POST /bug-reports (signed in; 5 per hour per user and IP, SEC-14): stores the report, then forwards the sanitized
// version (escaped Markdown, neutralized mentions, app-origin page URL only). A forwarding failure is recorded, not
// thrown: the receipt says failed and the report stays for the admins. Without a forwarder it stays received.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { gsiKeys, keys } from '../../data/keys';
import { transaction } from '../../data/transaction';
import { body, callerUserId, json } from '../../handler-support';
import { errors } from '../../http/problem';
import { assertAppPageUrl, sanitizeBugReport, type BugReportRecord } from '../../workspace/bug-reports';
import { cleanText } from '../../workspace/common';
import { getUploadRecord } from '../../workspace/uploads';

export default defineHandler('submitBugReport', async (ctx) => {
  const input = body<Schema<'BugReportCreate'>>(ctx);
  const userId = callerUserId(ctx);
  const pageUrl = input.pageUrl ? assertAppPageUrl(ctx, input.pageUrl) : undefined;
  let screenshotKey: string | undefined;
  if (input.screenshotUploadId) {
    const upload = await getUploadRecord(ctx, input.screenshotUploadId);
    if (!upload || upload.purpose !== 'bug_screenshot' || upload.status !== 'completed' || upload.ownerId !== userId) {
      throw errors.unprocessable('UPLOAD_NOT_USABLE', 'screenshotUploadId must be your completed bug_screenshot upload.');
    }
    screenshotKey = upload.objectKey;
  }
  const description = cleanText(input.description, 5000);
  if (description.length < 10) throw errors.unprocessable('INVALID_DESCRIPTION', 'The description needs at least 10 characters.');
  const now = ctx.now.toISOString();
  const record: BugReportRecord = {
    id: ctx.deps.ids.next(),
    status: 'received',
    description,
    ...(pageUrl ? { pageUrl } : {}),
    ...(input.browserInfo ? { browserInfo: cleanText(input.browserInfo, 500) } : {}),
    reporterUserId: userId,
    ...(screenshotKey ? { screenshotKey } : {}),
    createdAt: now,
    updatedAt: now,
  };
  const key = keys.bugReport(record.id);
  await transaction(ctx.deps.table)
    .put({ ...key, ...gsiKeys.bugReportList(now, record.id), type: 'BugReport', ...record }, { condition: 'attribute_not_exists(PK)' })
    .commit();
  const forwarder = ctx.deps.bugReportForwarder;
  if (!forwarder) return json(201, { id: record.id, status: 'received', githubIssueNumber: null } satisfies Schema<'BugReportReceipt'>, { location: `/v1/bug-reports/${record.id}` });
  let receipt: Schema<'BugReportReceipt'>;
  try {
    const issue = await forwarder.forward(sanitizeBugReport(record));
    receipt = { id: record.id, status: 'forwarded', githubIssueNumber: issue.issueNumber };
    await ctx.deps.table.update({
      Key: key,
      UpdateExpression: 'SET #status = :s, githubIssueNumber = :n, githubIssueUrl = :u, updatedAt = :now',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: { ':s': 'forwarded', ':n': issue.issueNumber, ':u': issue.issueUrl, ':now': ctx.now.toISOString() },
    });
  } catch (err) {
    ctx.logger.warn('bug report forwarding failed', { bugReportId: record.id, error: err instanceof Error ? err.message : String(err) });
    receipt = { id: record.id, status: 'failed', githubIssueNumber: null };
    await ctx.deps.table.update({
      Key: key,
      UpdateExpression: 'SET #status = :s, updatedAt = :now',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: { ':s': 'failed', ':now': ctx.now.toISOString() },
    });
  }
  // The idempotency middleware records this response (the forward is not repeated on a replay).
  return json(201, receipt, { location: `/v1/bug-reports/${record.id}` });
});
