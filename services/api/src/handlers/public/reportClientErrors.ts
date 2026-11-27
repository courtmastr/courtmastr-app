// POST /public/client-errors (anonymous, rate limited per IP): the SPA's warn/error entries become structured log
// lines in this function's log group and the ClientError metric. Nothing is written to the table, and the free text
// goes through the logger's redaction (emails, tokens), so the entries carry no PII.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body, json } from '../../handler-support';

type ClientErrorEvent = Schema<'ClientErrorEvent'>;

/** Router path without query string or hash: those can carry tokens or names. */
const clientRoute = (route: string | undefined): string | null => (route ? route.split(/[?#]/, 1)[0] || '/' : null);

const logFields = (event: ClientErrorEvent, release: string | null): Record<string, unknown> => ({
  source: 'spa',
  release,
  clientLevel: event.level,
  clientMessage: event.message,
  errorName: event.errorName ?? null,
  stack: event.stack ?? null,
  route: clientRoute(event.route),
  apiStatus: event.status ?? null,
  apiCode: event.code ?? null,
  // The failed API call's correlationId; the request id of this report is logged as requestId.
  apiCorrelationId: event.correlationId ?? null,
  occurredAt: event.occurredAt,
});

export default defineHandler('reportClientErrors', async (ctx) => {
  const report = body<Schema<'ClientErrorReport'>>(ctx);
  const release = report.release ?? null;
  // warn, whatever the client level: these are the browser's failures, not this function's.
  for (const event of report.events) ctx.logger.warn('client error reported', logFields(event, release));
  ctx.deps.metrics.count({ ClientError: report.events.length });
  return json(202, { accepted: report.events.length } satisfies Schema<'ClientErrorReceipt'>);
});
