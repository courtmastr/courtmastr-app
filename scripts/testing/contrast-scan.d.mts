import type { Page } from 'playwright';
import type { ScanView } from './contrast-gate.mjs';

export interface ProbeResult extends Omit<ScanView, 'page' | 'width'> {
  checked: number;
  h1: string[];
  dark: boolean;
  nonTextChecked: { focus: number; boundary: number; marker: number };
  smallTargets: unknown[];
}
export declare const probePage: () => Promise<ProbeResult>;
export declare const unnamedControls: (page: Page) => Promise<Array<{ role: string; where: string; disabled: boolean; html: string }>>;
export declare const report: (results: Array<ScanView & Record<string, unknown>>) => string;
export declare const readBaseline: () => Record<string, number>;
export declare const writeBaseline: (results: ScanView[]) => void;
