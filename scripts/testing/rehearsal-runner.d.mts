export type RehearsalArgs = Record<string, string | true>;

export interface RehearsalOptions {
  api: string;
  seed: 'fresh' | 'migrated';
  races: number;
  out: string;
  devTokens: boolean;
  tokensJson: string | undefined;
  tokensEnv: string;
  tournamentSlug: string | undefined;
  orgId: string | undefined;
  day: string | undefined;
}

export interface ApiResult {
  status: number;
  body: Record<string, unknown>;
  ms: number;
  version?: string;
}

export interface CallOptions {
  token?: string;
  body?: unknown;
  version?: string | number | null;
  key?: string;
}

export interface ApiClient {
  stats: { throttled: number };
  call: (method: string, path: string, opts?: CallOptions) => Promise<ApiResult>;
  v1: (method: string, path: string, opts?: CallOptions) => Promise<ApiResult>;
}

export type Outcome = 'pass' | 'fail' | 'gap' | 'warn';

export interface StepRow {
  step: string;
  expectation: string;
  observed: string;
  outcome: Outcome;
  ms: number | null;
}

export interface Recorder {
  rows: StepRow[];
  check: (step: string, expectation: string, observed: unknown, ok: boolean, ms?: number) => boolean;
  gap: (step: string, expectation: string, reason: string) => boolean;
  step: (step: string, expectation: string, fn: () => Promise<void>) => Promise<void>;
}

export interface RaceResponse {
  status: number;
  body?: { code?: string } & Record<string, unknown>;
}

export interface RaceInput<C, R extends RaceResponse> {
  runs: number;
  setup: (i: number) => Promise<C>;
  requests: (ctx: C) => Array<() => Promise<R>>;
  classify: (results: R[], ctx: C) => string | null | Promise<string | null>;
}

export interface RaceResult {
  ok: boolean;
  outcomes: Record<string, number>;
  disallowed: number;
  serverErrors: number;
  examples: string[];
  bothOrderings: boolean;
}

export interface ResultMeta {
  rehearsal: string;
  seed: string;
  api: string;
  races: number;
  startedAt: string;
  [key: string]: unknown;
}

export interface RehearsalResult extends ResultMeta {
  /** The commit under test (REHEARSAL_COMMIT, GITHUB_SHA or git HEAD); null when unknown. */
  commit: string | null;
  finishedAt: string;
  totals: Record<Outcome, number>;
  rows: StepRow[];
}

export function parseArgs(argv: readonly string[]): RehearsalArgs;
export function optionsFrom(args: RehearsalArgs, env?: Record<string, string | undefined>): RehearsalOptions;
export function apiClient(base: string, options?: { sleep?: (seconds: number) => Promise<void> }): ApiClient;
export function loadTokens(options: RehearsalOptions, client: ApiClient, roles: readonly string[]): Promise<Map<string, string>>;
export function createRecorder(): Recorder;
export function race<C, R extends RaceResponse>(input: RaceInput<C, R>): Promise<RaceResult>;
export function writeResults(out: string, meta: ResultMeta, rows: StepRow[]): Promise<RehearsalResult>;
export function jsonDiff(a: unknown, b: unknown, limit?: number): string[];
export function playerEmail(tokens: Map<string, string>, name: string, fallback: string): string;
export function playerToken(options: RehearsalOptions, client: ApiClient, tokens: Map<string, string>, name: string, email: string): Promise<string | null>;
export function staffRoles(tokens: Map<string, string>): Array<[string, string]>;
export function zonedInstant(day: string, hhmm: string, timeZone: string): string;

export function currentCommit(env?: Record<string, string | undefined>): string | null;
