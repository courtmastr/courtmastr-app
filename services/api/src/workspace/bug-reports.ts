// Bug reports (E5, SEC-14): authenticated only and rate limited (sub+ip). The page URL must be an https URL on one
// of the app's own origins; every free-text field is control-stripped and Markdown-escaped, and @mentions are
// neutralized, before anything is forwarded. The GitHub token comes from the SecretProvider (SSM), never the body.
import type { Schema } from '@courtmastr/api-types';
import type { RequestContext } from '../context';
import { errors } from '../http/problem';
import type { SanitizedBugReport } from '../integrations';
import { cleanText } from './common';

export interface BugReportRecord {
  readonly id: string;
  readonly status: 'received' | 'forwarded' | 'failed';
  readonly description: string;
  readonly pageUrl?: string;
  readonly browserInfo?: string;
  readonly reporterUserId: string;
  readonly screenshotKey?: string;
  readonly githubIssueNumber?: number | null;
  readonly githubIssueUrl?: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Escapes Markdown control characters and neutralizes @mentions and HTML (GitHub renders the issue body). */
export const escapeMarkdown = (text: string): string =>
  text
    .replace(/[\\`*_{}[\]()#+\-.!|~>]/g, (c) => `\\${c}`)
    .replace(/</g, '&lt;')
    .replace(/@/g, '&#64;');

/** The page URL must be https and on one of the configured app origins (no open redirect or phishing link). */
export const assertAppPageUrl = (ctx: RequestContext, pageUrl: string): string => {
  let url: URL;
  try {
    url = new URL(pageUrl);
  } catch {
    throw errors.unprocessable('INVALID_PAGE_URL', 'pageUrl is not a URL.');
  }
  const allowed = ctx.deps.config.appOrigins.filter((o) => o.startsWith('https://'));
  if (url.protocol !== 'https:' || !allowed.includes(url.origin) || url.username || url.password) {
    throw errors.unprocessable('INVALID_PAGE_URL', 'pageUrl must be an https URL on the CourtMastr app.');
  }
  return url.toString();
};

export const sanitizeBugReport = (record: BugReportRecord): SanitizedBugReport => {
  const oneLine = cleanText(record.description, 5000).replace(/\s+/g, ' ');
  const title = `[Bug] ${oneLine.slice(0, 80).replace(/@/g, '(at)')}`;
  const lines = [
    `**Report:** ${record.id}`,
    `**Reporter:** ${record.reporterUserId}`,
    `**Page:** ${record.pageUrl ? escapeMarkdown(record.pageUrl) : 'not provided'}`,
    `**Browser:** ${record.browserInfo ? escapeMarkdown(cleanText(record.browserInfo, 500)) : 'not provided'}`,
    `**Screenshot:** ${record.screenshotKey ? 'attached (admin console)' : 'none'}`,
    '',
    escapeMarkdown(cleanText(record.description, 5000)),
  ];
  return { id: record.id, title, body: lines.join('\n') };
};

export const bugReportToApi = (r: BugReportRecord, screenshotUrl: string | null): Schema<'BugReport'> => ({
  id: r.id,
  status: r.status,
  description: r.description,
  ...(r.pageUrl ? { pageUrl: r.pageUrl } : {}),
  ...(r.browserInfo ? { browserInfo: r.browserInfo } : {}),
  reporterUserId: r.reporterUserId,
  githubIssueNumber: r.githubIssueNumber ?? null,
  githubIssueUrl: r.githubIssueUrl ?? null,
  screenshotUrl,
  createdAt: r.createdAt,
});
