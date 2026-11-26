import type { ErrorObject } from 'ajv';

/** An Ajv standalone validator. On failure it returns false and sets `errors`. */
export interface RequestValidator {
  (data: unknown): boolean;
  errors?: ErrorObject[] | null;
}

/** The exports of one generated `validators/<operationId>.gen.js` module. */
export interface OperationValidators {
  readonly operationId: string;
  readonly bodyRequired: boolean;
  /** Path parameters (closed; IDs are pattern-checked before any authz lookup). */
  readonly path: RequestValidator | null;
  /** Query parameters (closed; scalar values coerced from strings, arrays must already be split). */
  readonly query: RequestValidator | null;
  /** Request headers keyed by lower-case name (open: other headers are allowed). */
  readonly headers: RequestValidator | null;
  /** JSON request body (closed, never coerced). */
  readonly body: RequestValidator | null;
}
