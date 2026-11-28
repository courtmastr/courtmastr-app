// Structured client logger (ADR-001 4.9, E10). Every call becomes one entry { level, message, context, time }: the
// first string argument is the message, objects are merged into the context and Error arguments become
// context.error = { name, message, stack }. Sensitive names (emails, tokens, PINs, people's names) are masked and
// emails and tokens inside text are replaced before the entry is printed or reported.
// Error entries also go to the installed sink (src/services/clientErrors.ts: POST /v1/public/client-errors).

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export type LogContext = Record<string, unknown>;

export interface LogEntry {
  readonly level: LogLevel;
  readonly message: string;
  readonly context: LogContext;
  /** ISO 8601. */
  readonly time: string;
}

export type LogSink = (entry: LogEntry) => void;

// import.meta.env is Vite-specific; guard for Node.js contexts (seed scripts, tsx).
const _metaEnv = (import.meta as unknown as { env?: Record<string, unknown> }).env ?? {};
const isDev = (_metaEnv.DEV as boolean | undefined) ?? true;
const isInfoEnabled = _metaEnv.VITE_ENABLE_INFO_LOGS === 'true';

export const REDACTED = '[REDACTED]';

const SENSITIVE_KEYS: ReadonlySet<string> = new Set([
  'authorization', 'cookie', 'password', 'pin', 'pepper', 'secret', 'token', 'email', 'phone', 'firstname', 'lastname',
  'displayname', 'fullname', 'playername', 'teamname', 'address', 'ip',
]);
const SENSITIVE_SUFFIXES = ['password', 'pin', 'secret', 'token', 'email', 'phone', 'cookie'];

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/g;
const JWT = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
const VOLUNTEER_TOKEN = /\bcmv1~[A-Za-z0-9_~-]+/g;
const MAX_DEPTH = 5;

const isSensitiveKey = (key: string): boolean => {
  const normalized = key.toLowerCase().replace(/[-_]/g, '');
  return SENSITIVE_KEYS.has(normalized) || SENSITIVE_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
};

/** Masks emails and credentials inside free text. */
export const redactText = (text: string): string =>
  text.replace(BEARER, '$1 [REDACTED]').replace(JWT, '[jwt]').replace(VOLUNTEER_TOKEN, '[volunteer-token]').replace(EMAIL, '[email]');

const errorFields = (error: Error): LogContext => ({ name: error.name, message: redactText(error.message), stack: error.stack ? redactText(error.stack) : undefined });

const redactValue = (value: unknown, depth: number): unknown => {
  if (typeof value === 'string') return redactText(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return '[truncated]';
  if (value instanceof Error) return { ...redactPlain(value, depth), ...errorFields(value) };
  if (Array.isArray(value)) return value.map((item) => redactValue(item, depth + 1));
  if (value instanceof Date) return value.toISOString();
  return redactPlain(value, depth);
};

function redactPlain(value: object, depth: number): LogContext {
  const out: LogContext = {};
  for (const [key, item] of Object.entries(value)) out[key] = isSensitiveKey(key) ? REDACTED : redactValue(item, depth + 1);
  return out;
}

/** Builds the structured entry for one logger call. */
export const toLogEntry = (level: LogLevel, args: readonly unknown[], now: Date = new Date()): LogEntry => {
  const words: string[] = [];
  const context: LogContext = {};
  for (const arg of args) {
    if (arg instanceof Error) context.error = redactValue(arg, 0);
    else if (arg !== null && typeof arg === 'object' && !Array.isArray(arg)) Object.assign(context, redactValue(arg, 0));
    else if (Array.isArray(arg)) context.items = redactValue(arg, 0);
    else if (arg !== undefined) words.push(String(arg));
  }
  const message = redactText(words.join(' ')) || (context.error as { message?: string } | undefined)?.message || level;
  return { level, message, context, time: now.toISOString() };
};

let sink: LogSink | null = null;

/** Installs (or with null removes) the receiver of error entries. */
export const setLogSink = (next: LogSink | null): void => {
  sink = next;
};

const CONSOLE: Record<LogLevel, (...data: unknown[]) => void> = {
  debug: (...data) => console.debug(...data),
  info: (...data) => console.info(...data),
  warn: (...data) => console.warn(...data),
  error: (...data) => console.error(...data),
};

const write = (level: LogLevel, args: readonly unknown[]): void => {
  const entry = toLogEntry(level, args);
  if (Object.keys(entry.context).length > 0) CONSOLE[level](`[${level}] ${entry.message}`, entry.context);
  else CONSOLE[level](`[${level}] ${entry.message}`);
  if (level === 'error' && sink) sink(entry);
};

export const logger = {
  debug: (...args: unknown[]): void => {
    if (isDev) write('debug', args);
  },
  info: (...args: unknown[]): void => {
    if (isInfoEnabled) write('info', args);
  },
  warn: (...args: unknown[]): void => {
    write('warn', args);
  },
  error: (...args: unknown[]): void => {
    write('error', args);
  },
};
