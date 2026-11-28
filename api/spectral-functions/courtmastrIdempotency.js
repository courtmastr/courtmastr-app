// ADR-001 4.2 rule 2: every POST, PATCH or DELETE (and PUT) under /matches/*, /bracket(s)/* or /check-in(s)/*
// declares an `Idempotency-Key` header parameter. Options:
//   methods:  methods the rule applies to
//   segments: path segments (exact match) that put an operation "under" a guarded collection
//   header:   header name (case-insensitive)
import { isObject, operationLocation, operationParameters, resolveLocalRef } from './lib.js';

export default (operation, options, context) => {
  if (!isObject(operation)) return [];
  const doc = context.document.data;
  const { path, method } = operationLocation(context);
  if (!(options.methods ?? []).includes(method)) return [];
  const segments = path.split('/').filter(Boolean);
  const guarded = segments.some((segment) => (options.segments ?? []).includes(segment));
  if (!guarded) return [];
  const pathItem = resolveLocalRef(doc, `#/paths/${path.replace(/~/g, '~0').replace(/\//g, '~1')}`);
  const header = String(options.header ?? 'Idempotency-Key').toLowerCase();
  const declared = operationParameters(doc, pathItem, operation).some((p) => p.in === 'header' && String(p.name).toLowerCase() === header);
  return declared
    ? []
    : [{ message: `${method.toUpperCase()} ${path} mutates match, bracket or check-in state and must declare the ${options.header ?? 'Idempotency-Key'} header.`, path: [...context.path] }];
};
