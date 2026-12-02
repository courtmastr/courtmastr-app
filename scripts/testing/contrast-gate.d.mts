export interface ScanView {
  page: string;
  width: number;
  fails?: Array<{ where: string; sample: string; fg: string; bg: string; ratio: number; need: number }>;
  nonText?: Array<{ check: string; where: string; sample: string; fg: string; bg: string; ratio: number }>;
  notCounted?: unknown[];
}
export declare const viewKey: (r: Pick<ScanView, 'page' | 'width'>) => string;
export declare const evaluateGate: (results: ScanView[], baseline?: Record<string, number>) => { ok: boolean; failures: string[]; unbaselined: string[] };
export declare const nextBaseline: (results: ScanView[], baseline?: Record<string, number>) => Record<string, number>;
