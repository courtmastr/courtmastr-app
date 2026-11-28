// Steps 2 and 3 (ADR-001 4.2 rule 4, 4.4): path IDs are pattern-checked first (authz builds keys from them),
// then the generated Ajv standalone validators check query, headers and the JSON body. Bodies are closed schemas,
// so unknown fields (for example `role`, SEC-01) are rejected with 400 problem+json.
import { OPERATIONS, requestValidators, type OperationId, type OperationValidators, type RequestValidator } from '@courtmastr/api-schema';
import { errors, type ProblemFieldError } from '../http/problem';
import type { ApiRequest } from '../http/types';

type ErrorObject = NonNullable<RequestValidator['errors']>[number];

const cache = new Map<OperationId, Promise<OperationValidators>>();

export const loadValidators = (operationId: OperationId): Promise<OperationValidators> => {
  let loaded = cache.get(operationId);
  if (!loaded) {
    loaded = requestValidators[operationId]();
    cache.set(operationId, loaded);
  }
  return loaded;
};

type Part = 'path' | 'query' | 'headers' | 'body';

const escapePointer = (segment: string): string => segment.replace(/~/g, '~0').replace(/\//g, '~1');

/** Maps Ajv errors to problem `errors[]`: JSON Pointers into the body, parameter names for path/query/headers. */
export const toFieldErrors = (part: Part, ajvErrors: readonly ErrorObject[] | null | undefined): ProblemFieldError[] => {
  const out: ProblemFieldError[] = [];
  const seen = new Set<string>();
  for (const error of ajvErrors ?? []) {
    let pointer = error.instancePath;
    let code = error.keyword;
    const params = error.params as Record<string, unknown>;
    if (error.keyword === 'additionalProperties' && typeof params.additionalProperty === 'string') {
      pointer = `${pointer}/${escapePointer(params.additionalProperty)}`;
      code = 'unknown_field';
    } else if (error.keyword === 'required' && typeof params.missingProperty === 'string') {
      pointer = `${pointer}/${escapePointer(params.missingProperty)}`;
    }
    if (part !== 'body') pointer = pointer.replace(/^\//, '').split('/')[0] || part;
    else if (pointer === '') pointer = '/';
    const id = `${pointer}|${code}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ pointer, code, detail: part === 'body' ? error.message : `${part} parameter: ${error.message ?? 'invalid'}` });
  }
  return out;
};

const run = (part: Part, validator: RequestValidator | null, data: unknown): void => {
  if (!validator) return;
  if (!validator(data)) {
    throw errors.badRequest(
      part === 'path' ? 'INVALID_PATH_PARAMETER' : 'VALIDATION_FAILED',
      part === 'body' ? 'The request body does not match the schema.' : `Invalid ${part} parameters.`,
      toFieldErrors(part, validator.errors),
    );
  }
};

/** Step 2: path parameters only (IDs reach keys through authz, so they are checked before anything else). */
export const validatePath = async (operationId: OperationId, request: ApiRequest): Promise<void> => {
  const validators = await loadValidators(operationId);
  run('path', validators.path, request.pathParams);
};

const JSON_CONTENT_TYPE = /^application\/json(\s*;.*)?$/i;

/** Step 3: query (coerced from strings, defaults applied), headers and body. Mutates `request.query` and `request.body`. */
export const validateRequest = async (operationId: OperationId, request: ApiRequest): Promise<void> => {
  const validators = await loadValidators(operationId);

  const query: Record<string, unknown> = { ...request.query };
  // Form-style arrays (`?status=a,b`; a repeated parameter is comma-joined by the gateway) become lists, so Ajv
  // validates and coerces each item.
  for (const name of validators.queryArrays) {
    const value = query[name];
    if (typeof value === 'string') query[name] = value === '' ? [] : value.split(',');
  }
  if (validators.query) run('query', validators.query, query);
  else if (Object.keys(query).length > 0) {
    throw errors.badRequest('VALIDATION_FAILED', 'This operation takes no query parameters.', Object.keys(query).map((name) => ({ pointer: name, code: 'unknown_field' })));
  }
  request.query = query;

  // A missing required If-Match is 428 Precondition Required (RFC 6585, as the spec documents), not a 400.
  if (OPERATIONS[operationId].ifMatch === 'required' && request.headers['if-match'] === undefined) throw errors.preconditionRequired();
  run('headers', validators.headers, { ...request.headers });

  const raw = request.rawBody;
  const hasBody = raw !== undefined && raw.length > 0;
  if (!validators.body) {
    if (hasBody) throw errors.badRequest('VALIDATION_FAILED', 'This operation takes no request body.', [{ pointer: '/', code: 'unexpected_body' }]);
    request.body = undefined;
    return;
  }
  if (!hasBody) {
    if (validators.bodyRequired) throw errors.badRequest('VALIDATION_FAILED', 'A JSON request body is required.', [{ pointer: '/', code: 'required' }]);
    request.body = undefined;
    return;
  }
  const contentType = request.headers['content-type'];
  if (!contentType || !JSON_CONTENT_TYPE.test(contentType)) {
    throw errors.badRequest('UNSUPPORTED_MEDIA_TYPE', 'Send the body as application/json.');
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    throw errors.badRequest('MALFORMED_JSON', 'The request body is not valid JSON.', [{ pointer: '/', code: 'json' }]);
  }
  run('body', validators.body, body);
  request.body = body;
};
