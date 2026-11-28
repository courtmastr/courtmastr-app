/**
 * Optional diagnostics sink for domain functions. The domain package never
 * writes to the console itself; callers pass their own logger (the SPA passes
 * `@/utils/logger`). Defaults to a no-op so the functions stay side-effect free.
 */
export interface DomainLogger {
  debug: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
}

export const NOOP_LOGGER: DomainLogger = {
  debug: (): void => {},
  warn: (): void => {},
};
