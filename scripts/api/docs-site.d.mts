// Types for scripts/api/docs-site.mjs (imported by tests/unit/api-docs-site.test.ts).
type Json = Record<string, unknown>;
export interface ErrorEntry { code: string; statuses: number[]; message: string }
export interface Sources {
  spec: Json;
  errors: ErrorEntry[];
  errorHints: Json;
  site: Json;
  fields: Json;
  operations: Json;
  guides: { file: string; text: string }[];
  changelog: string;
}
export interface Coverage {
  operations: number;
  fields: number;
  undocumented: string[];
  thinOps: string[];
  noRequestExample: string[];
  internalTerms: string[];
}
export declare const SCALAR_VERSION: string;
export declare const INTERNAL_TERMS: RegExp;
export declare const loadSources: () => Promise<Sources>;
export declare const isPartnerOperation: (pathKey: string, op: Json) => boolean;
export declare const publishSpec: (sources: Sources, variant: 'public' | 'internal') => { spec: Json; problems: string[] };
export declare const coverage: (spec: Json) => Coverage;
export declare const cleanText: (text: string) => string;
export declare const accessText: (authz: Json | undefined, variant: 'public' | 'internal') => string[];
export declare const renderIndex: (args: { title: string; description: string; variant: 'public' | 'internal' }) => string;
export declare const renderInit: (args: { servers: Json[]; variant: 'public' | 'internal' }) => string;
