// Client error reporting (E10): the structured logger's error entries, batched to POST /v1/public/client-errors.
// The request is anonymous and the entries are redacted by the logger first; the server redacts again and only logs
// them. Bounded so a failure loop cannot flood the API: at most 20 entries per request, one request per flush
// interval, MAX_PER_SESSION entries per page load, and the reporter never reports its own failures.
import type { Schema } from '@courtmastr/api-types';
import { api, CLIENT_VERSION } from '@/services/api';
import { setLogSink, type LogEntry } from '@/utils/logger';

type ClientErrorEvent = Schema<'ClientErrorEvent'>;
type ClientErrorReport = Schema<'ClientErrorReport'>;

export const MAX_BATCH = 20;
export const MAX_PER_SESSION = 100;
const MAX_MESSAGE = 1000;
const MAX_STACK = 4000;
const CODE = /^[A-Z0-9_]+$/;
const CORRELATION_ID = /^[A-Za-z0-9=_-]{1,64}$/;
const RELEASE = /^[A-Za-z0-9._+-]{1,64}$/;

export interface ClientErrorReporterOptions {
  readonly send: (report: ClientErrorReport) => Promise<unknown>;
  /** The matched route pattern (never the concrete URL, which can carry tokens). */
  readonly route?: () => string | undefined;
  readonly release?: string;
  readonly flushDelayMs?: number;
  readonly schedule?: (flush: () => void, delayMs: number) => void;
}

export interface ClientErrorReporter {
  readonly report: (entry: LogEntry) => void;
  readonly flush: () => Promise<void>;
}

const text = (value: unknown, max: number): string | undefined => (typeof value === 'string' && value.length > 0 ? value.slice(0, max) : undefined);

/** One log entry as a ClientErrorEvent: the message, the error, and the API call fields when the context has them. */
export const toClientErrorEvent = (entry: LogEntry, route?: string): ClientErrorEvent => {
  const { context } = entry;
  const error = (context.error ?? {}) as { name?: unknown; stack?: unknown };
  const status = typeof context.status === 'number' && Number.isInteger(context.status) && context.status >= 0 && context.status <= 599 ? context.status : undefined;
  const code = typeof context.code === 'string' && CODE.test(context.code) ? context.code.slice(0, 80) : undefined;
  const correlationId = typeof context.correlationId === 'string' && CORRELATION_ID.test(context.correlationId) ? context.correlationId : undefined;
  const event: ClientErrorEvent = {
    level: entry.level === 'warn' ? 'warn' : 'error',
    message: entry.message.slice(0, MAX_MESSAGE) || 'error',
    occurredAt: entry.time,
  };
  const errorName = text(error.name, 100);
  const stack = text(error.stack, MAX_STACK);
  const path = text(route?.split(/[?#]/, 1)[0], 200);
  return {
    ...event,
    ...(errorName ? { errorName } : {}),
    ...(stack ? { stack } : {}),
    ...(path ? { route: path } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(code ? { code } : {}),
    ...(correlationId ? { correlationId } : {}),
  };
};

export const createClientErrorReporter = (options: ClientErrorReporterOptions): ClientErrorReporter => {
  const delay = options.flushDelayMs ?? 2000;
  const schedule = options.schedule ?? ((flush: () => void, ms: number): void => void setTimeout(flush, ms));
  const release = options.release && RELEASE.test(options.release) ? options.release : undefined;
  let queue: ClientErrorEvent[] = [];
  let accepted = 0;
  let scheduled = false;
  let warned = false;

  const flush = async (): Promise<void> => {
    scheduled = false;
    while (queue.length > 0) {
      const events = queue.slice(0, MAX_BATCH);
      queue = queue.slice(MAX_BATCH);
      try {
        await options.send({ ...(release ? { release } : {}), events });
      } catch (err) {
        // Not through the logger: a report of a failed report would loop. Dropped entries stay in the console.
        if (!warned) console.warn('[warn] client error reporting failed; entries dropped', err);
        warned = true;
        queue = [];
      }
    }
  };

  const report = (entry: LogEntry): void => {
    if (accepted >= MAX_PER_SESSION) return;
    accepted += 1;
    queue.push(toClientErrorEvent(entry, options.route?.()));
    if (scheduled) return;
    scheduled = true;
    schedule(() => void flush(), queue.length >= MAX_BATCH ? 0 : delay);
  };

  return { report, flush };
};

/** Installs the reporter as the logger's sink (production builds; main.ts). Returns the reporter. */
export const installClientErrorReporting = (route: () => string | undefined): ClientErrorReporter => {
  const reporter = createClientErrorReporter({
    route,
    release: CLIENT_VERSION,
    // The raw client, not call(): call() logs failures, which would report again.
    send: async (report) => {
      const { error, response } = await api.POST('/public/client-errors', { body: report });
      if (error !== undefined || !response.ok) throw new Error(`client error report answered ${response.status}`);
    },
  });
  setLogSink(reporter.report);
  if (typeof window !== 'undefined') window.addEventListener('pagehide', () => void reporter.flush());
  return reporter;
};
