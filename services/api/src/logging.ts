// Structured JSON logging through Powertools for AWS Lambda. Handlers and middleware depend on the small
// AppLogger interface so tests can capture or silence output.
// Every entry carries the Lambda request id of the current invocation (beginInvocation) and passes through the
// redaction list below: no PII and no credentials reach CloudWatch (ADR-001 4.9).
import { Logger } from '@aws-lambda-powertools/logger';

export type LogAttributes = Record<string, unknown>;

export const REDACTED = '[REDACTED]';

/**
 * Attribute names whose values are never logged, compared lower-case with `-` and `_` removed. A name also matches
 * when it ends in one of SENSITIVE_SUFFIXES (`newPin`, `accessToken`, `contactEmail`, `sourceIp`).
 */
const SENSITIVE_KEYS: ReadonlySet<string> = new Set([
  'authorization', 'cookie', 'setcookie', 'password', 'pin', 'pepper', 'secret', 'token', 'email', 'phone',
  'firstname', 'lastname', 'displayname', 'fullname', 'playername', 'teamname', 'address', 'ip', 'useragent',
]);
const SENSITIVE_SUFFIXES = ['password', 'pin', 'pepper', 'secret', 'token', 'email', 'phone', 'sourceip', 'clientip', 'cookie'];

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/g;
const JWT = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
const VOLUNTEER_TOKEN = /\bcmv1~[A-Za-z0-9_~-]+/g;
/** Partner API keys (`cmk_<credentialId>.<secret>`); a truncated key is masked too. */
const PARTNER_KEY = /\bcmk_[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]*)?/g;

const isSensitiveKey = (key: string): boolean => {
  const normalized = key.toLowerCase().replace(/[-_]/g, '');
  return SENSITIVE_KEYS.has(normalized) || SENSITIVE_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
};

/** Masks emails and credentials inside free text (error messages, client reports). */
export const redactText = (text: string): string =>
  text.replace(BEARER, '$1 [REDACTED]').replace(JWT, '[jwt]').replace(VOLUNTEER_TOKEN, '[volunteer-token]').replace(PARTNER_KEY, '[partner-key]').replace(EMAIL, '[email]');

const MAX_DEPTH = 6;

const redactValue = (value: unknown, depth: number): unknown => {
  if (typeof value === 'string') return redactText(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return '[truncated]';
  if (value instanceof Error) return { name: value.name, message: redactText(value.message), stack: value.stack ? redactText(value.stack) : undefined };
  if (Array.isArray(value)) return value.map((item) => redactValue(item, depth + 1));
  if (value instanceof Date) return value.toISOString();
  const out: LogAttributes = {};
  for (const [key, item] of Object.entries(value as LogAttributes)) out[key] = isSensitiveKey(key) ? REDACTED : redactValue(item, depth + 1);
  return out;
};

/** Applies the redaction list to log attributes (sensitive names masked, emails and tokens masked in strings). */
export const redactAttributes = (attributes: LogAttributes): LogAttributes => redactValue(attributes, 0) as LogAttributes;

/** The Lambda invocation being served. A container serves one invocation at a time, so module state is safe. */
let invocation: LogAttributes = {};

/**
 * Called first by every Lambda entry point: later entries carry `awsRequestId` (and `correlationId` when the event
 * has one, such as the API Gateway request id) until the next invocation starts.
 */
export const beginInvocation = (context: { readonly awsRequestId?: string } | undefined, correlationId?: string): void => {
  invocation = {};
  if (context?.awsRequestId) invocation.awsRequestId = context.awsRequestId;
  if (correlationId) invocation.correlationId = correlationId;
};

export interface AppLogger {
  debug(message: string, attributes?: LogAttributes): void;
  info(message: string, attributes?: LogAttributes): void;
  warn(message: string, attributes?: LogAttributes): void;
  error(message: string, attributes?: LogAttributes): void;
  /** A logger whose every entry carries `attributes` (request id, operation id). */
  child(attributes: LogAttributes): AppLogger;
}

type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR' | 'SILENT';

class PowertoolsAppLogger implements AppLogger {
  constructor(private readonly logger: Logger) {}

  private entry(attributes: LogAttributes): LogAttributes {
    return { ...invocation, ...redactAttributes(attributes) };
  }

  debug(message: string, attributes: LogAttributes = {}): void {
    this.logger.debug(redactText(message), this.entry(attributes));
  }

  info(message: string, attributes: LogAttributes = {}): void {
    this.logger.info(redactText(message), this.entry(attributes));
  }

  warn(message: string, attributes: LogAttributes = {}): void {
    this.logger.warn(redactText(message), this.entry(attributes));
  }

  error(message: string, attributes: LogAttributes = {}): void {
    this.logger.error(redactText(message), this.entry(attributes));
  }

  child(attributes: LogAttributes): AppLogger {
    const child = this.logger.createChild();
    child.appendKeys(redactAttributes(attributes) as Parameters<Logger['appendKeys']>[0]);
    return new PowertoolsAppLogger(child);
  }
}

export const createLogger = (options: { serviceName?: string; logLevel?: LogLevel } = {}): AppLogger =>
  new PowertoolsAppLogger(
    new Logger({
      serviceName: options.serviceName ?? (process.env.POWERTOOLS_SERVICE_NAME || 'courtmastr-api'),
      logLevel: options.logLevel ?? ((process.env.POWERTOOLS_LOG_LEVEL as LogLevel | undefined) ?? 'INFO'),
    }),
  );

/** A logger that records entries in memory (tests), redacted exactly like the Lambda logger. */
export class MemoryLogger implements AppLogger {
  constructor(
    readonly entries: { level: string; message: string; attributes: LogAttributes }[] = [],
    private readonly base: LogAttributes = {},
  ) {}

  private push(level: string, message: string, attributes: LogAttributes = {}): void {
    this.entries.push({ level, message: redactText(message), attributes: { ...invocation, ...redactAttributes({ ...this.base, ...attributes }) } });
  }

  debug(message: string, attributes?: LogAttributes): void {
    this.push('debug', message, attributes);
  }

  info(message: string, attributes?: LogAttributes): void {
    this.push('info', message, attributes);
  }

  warn(message: string, attributes?: LogAttributes): void {
    this.push('warn', message, attributes);
  }

  error(message: string, attributes?: LogAttributes): void {
    this.push('error', message, attributes);
  }

  child(attributes: LogAttributes): AppLogger {
    return new MemoryLogger(this.entries, { ...this.base, ...attributes });
  }
}
