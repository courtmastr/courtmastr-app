// Structured JSON logging through Powertools for AWS Lambda. Handlers and middleware depend on the small
// AppLogger interface so tests can capture or silence output.
import { Logger } from '@aws-lambda-powertools/logger';

export type LogAttributes = Record<string, unknown>;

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

  debug(message: string, attributes: LogAttributes = {}): void {
    this.logger.debug(message, attributes);
  }

  info(message: string, attributes: LogAttributes = {}): void {
    this.logger.info(message, attributes);
  }

  warn(message: string, attributes: LogAttributes = {}): void {
    this.logger.warn(message, attributes);
  }

  error(message: string, attributes: LogAttributes = {}): void {
    this.logger.error(message, attributes);
  }

  child(attributes: LogAttributes): AppLogger {
    const child = this.logger.createChild();
    child.appendKeys(attributes as Parameters<Logger['appendKeys']>[0]);
    return new PowertoolsAppLogger(child);
  }
}

export const createLogger = (options: { serviceName?: string; logLevel?: LogLevel } = {}): AppLogger =>
  new PowertoolsAppLogger(
    new Logger({
      serviceName: options.serviceName ?? 'courtmastr-api',
      logLevel: options.logLevel ?? ((process.env.POWERTOOLS_LOG_LEVEL as LogLevel | undefined) ?? 'INFO'),
    }),
  );

/** A logger that records entries in memory (tests). */
export class MemoryLogger implements AppLogger {
  constructor(
    readonly entries: { level: string; message: string; attributes: LogAttributes }[] = [],
    private readonly base: LogAttributes = {},
  ) {}

  private push(level: string, message: string, attributes: LogAttributes = {}): void {
    this.entries.push({ level, message, attributes: { ...this.base, ...attributes } });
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
