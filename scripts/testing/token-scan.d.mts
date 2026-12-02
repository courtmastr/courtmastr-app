export type Kind = 'hex' | 'rgb' | 'fontSize' | 'radius' | 'shadow' | 'gradient';
export interface Literal { kind: Kind; line: number; text: string }
export type Counts = Partial<Record<Kind, number>>;
export interface Violation { file: string; kind: Kind; count: number; allowed: number }
export declare const SCAN_ROOTS: Array<[string, string[]]>;
export declare const EXCLUDED: Set<string>;
export declare const KINDS: Record<Kind, RegExp>;
export declare const stripComments: (source: string) => string;
export declare const findLiterals: (source: string) => Literal[];
export declare const countKinds: (literals: Literal[]) => Counts;
export declare const compare: (current: Record<string, Counts>, baseline: Record<string, Counts>) => Violation[];
export declare const nextBaseline: (
  current: Record<string, Counts>,
  baseline: Record<string, Counts>,
) => { baseline: Record<string, Counts>; violations?: undefined } | { violations: Violation[]; baseline?: undefined };
export declare const scanRepo: (root?: string) => { current: Record<string, Counts>; literals: Record<string, Literal[]> };
