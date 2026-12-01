export interface SecurityHeaderExpectation {
  surfaces: Record<string, string>;
  headers: Record<string, string>;
  csp: { directives: string[]; directivesWithEnvironmentValues: Record<string, string> };
}

export interface SurfaceResult {
  surface: string;
  url: string;
  status: number;
  problems: string[];
}

type HeaderSource = { get(name: string): string | null } | Record<string, string | undefined>;
type FetchLike = (url: string, init?: { method?: string; redirect?: 'manual' }) => Promise<{ status: number; headers: HeaderSource }>;

export function loadExpected(file?: string): Promise<SecurityHeaderExpectation>;
export function parseCsp(header: string | null | undefined): Map<string, string>;
export function checkHeaders(headers: HeaderSource, expected: SecurityHeaderExpectation): string[];
export function surfaceUrls(base: string, expected: SecurityHeaderExpectation, slug: string): Array<[string, string]>;
export function run(options: { base: string; slug?: string; fetchImpl?: FetchLike; expected?: SecurityHeaderExpectation }): Promise<{ ok: boolean; results: SurfaceResult[] }>;
export function main(argv: readonly string[]): Promise<number>;
