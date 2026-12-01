import type { RehearsalResult } from './rehearsal-runner.mjs';

export const GATES: { liveP95Ms: number; liveMaxMs: number; publicPageMs: number };
export const FIXED_LINES: { pastDayAttendance: string; reminders: string[] };

export interface RaceCounts {
  outcomes: Record<string, number>;
  disallowed: number;
  serverErrors: number;
}

export interface LatencySurface {
  p95?: number;
  max?: number;
  [key: string]: unknown;
}

export interface LatencyFile {
  name: string;
  report: { screens?: Record<string, LatencySurface>; viewers?: LatencySurface; [key: string]: unknown };
}

export interface ManualInputs {
  table?: string;
  ranBy?: string;
  reconciliations?: Array<{ name: string; pass: boolean; differences?: string }>;
  idleCost?: { zero: boolean; note?: string };
  calendarStaffDelayMs?: number;
  publicPageMs?: number;
  owners?: Record<string, string>;
}

export interface ReportInput {
  results: Record<'a-fresh' | 'a-migrated' | 'b-fresh' | 'b-migrated', Partial<RehearsalResult> & Pick<RehearsalResult, 'rows'>>;
  transform: Record<string, unknown>;
  parity: Record<string, unknown>;
  latency?: LatencyFile[];
  manual?: ManualInputs;
  date: string;
}

export function commonCommit(results: Array<{ commit?: string | null }>): string;
export function raceCounts(row: { observed?: string }): RaceCounts;
export function latencyRows(files: LatencyFile[]): Array<Array<string | number>>;
export function incompleteReasons(input: Omit<ReportInput, 'date'>): string[];
export function buildReport(input: ReportInput): { commit: string; markdown: string };
export function assertOutsideRepo(out: string, root?: string): string;
export function main(argv: readonly string[]): Promise<string>;
