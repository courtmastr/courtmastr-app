// Custom metrics in CloudWatch Embedded Metric Format (ADR-001 4.9): one JSON line on stdout per emission, which
// CloudWatch Logs turns into metrics; no PutMetricData calls. Dimensions stay at Environment and OperationId, so the
// metric count (billed per metric-month) is bounded by the operations that actually emit.
import type { OperationAuthz, OperationId } from '@courtmastr/api-schema';
import type { ApiResponse } from './http/types';

export type MetricName =
  | 'ScoringCommand'
  | 'ScoringCommandError'
  | 'Conflict409'
  | 'PreconditionFailed412'
  | 'PreconditionRequired428'
  | 'IdempotentReplay'
  | 'RateLimited'
  | 'ClientError'
  | 'OrgPlayerIndexWriteFailed';

export type MetricCounts = Partial<Record<MetricName, number>>;

export interface MetricsSink {
  /** Emits counts that share `dimensions` (Environment is added by the sink). Empty counts emit nothing. */
  count(counts: MetricCounts, dimensions?: Readonly<Record<string, string>>): void;
}

export const DEFAULT_METRICS_NAMESPACE = 'CourtMastr';

/** One EMF document: the metric values and dimension values are top-level members, as the format requires. */
export const emfDocument = (
  namespace: string,
  counts: MetricCounts,
  dimensions: Readonly<Record<string, string>>,
  timestamp: number,
): Record<string, unknown> => {
  const names = (Object.keys(counts) as MetricName[]).filter((name) => (counts[name] ?? 0) > 0);
  return {
    _aws: {
      Timestamp: timestamp,
      CloudWatchMetrics: [{ Namespace: namespace, Dimensions: [Object.keys(dimensions)], Metrics: names.map((Name) => ({ Name, Unit: 'Count' })) }],
    },
    ...dimensions,
    ...Object.fromEntries(names.map((name) => [name, counts[name]])),
  };
};

export interface EmfMetricsOptions {
  readonly environment: string;
  readonly namespace?: string;
  /** Where each EMF line goes (default: stdout, unwrapped by the Lambda Text log format). */
  readonly write?: (line: string) => void;
  readonly now?: () => number;
}

export const createEmfMetrics = (options: EmfMetricsOptions): MetricsSink => {
  const namespace = options.namespace ?? DEFAULT_METRICS_NAMESPACE;
  const write = options.write ?? ((line: string): void => void process.stdout.write(`${line}\n`));
  const now = options.now ?? Date.now;
  return {
    count(counts, dimensions = {}) {
      if (!Object.values(counts).some((value) => (value ?? 0) > 0)) return;
      write(JSON.stringify(emfDocument(namespace, counts, { Environment: options.environment, ...dimensions }, now())));
    },
  };
};

export const noopMetrics: MetricsSink = { count: () => undefined };

/** EMF in a deployed function (COURTMASTR_ENV is set by Terraform), nothing elsewhere (tests, local runner). */
export const metricsFromEnv = (env: Readonly<Record<string, string | undefined>>): MetricsSink =>
  env.COURTMASTR_ENV ? createEmfMetrics({ environment: env.COURTMASTR_ENV, namespace: env.POWERTOOLS_METRICS_NAMESPACE || undefined }) : noopMetrics;

/** Records the counts in memory (tests). */
export class MemoryMetrics implements MetricsSink {
  readonly entries: { counts: MetricCounts; dimensions: Record<string, string> }[] = [];

  count(counts: MetricCounts, dimensions: Readonly<Record<string, string>> = {}): void {
    if (Object.values(counts).some((value) => (value ?? 0) > 0)) this.entries.push({ counts: { ...counts }, dimensions: { ...dimensions } });
  }

  total(name: MetricName, dimensions: Readonly<Record<string, string>> = {}): number {
    return this.entries
      .filter((entry) => Object.entries(dimensions).every(([key, value]) => entry.dimensions[key] === value))
      .reduce((sum, entry) => sum + (entry.counts[name] ?? 0), 0);
  }
}

const SCORING_TAG = 'Match commands';

/** The per-request counts: scoring commands (the Match commands tag), conflicts, replays and rate limits. */
export const requestMetrics = (operation: OperationAuthz | undefined, response: ApiResponse): MetricCounts => {
  const counts: MetricCounts = {};
  if (operation?.tag === SCORING_TAG) {
    counts.ScoringCommand = 1;
    if (response.status >= 500) counts.ScoringCommandError = 1;
  }
  if (response.status === 409) counts.Conflict409 = 1;
  else if (response.status === 412) counts.PreconditionFailed412 = 1;
  else if (response.status === 428) counts.PreconditionRequired428 = 1;
  else if (response.status === 429) counts.RateLimited = 1;
  if (response.headers?.['idempotent-replayed'] === 'true') counts.IdempotentReplay = 1;
  return counts;
};

export const operationDimensions = (operationId: OperationId | undefined): Record<string, string> => ({ OperationId: operationId ?? 'unknown' });
