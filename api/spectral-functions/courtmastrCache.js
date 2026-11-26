// ADR-001 7.1 R13: `x-courtmastr-cache` on public GETs. `origin: s3-readmodel` needs an `objectKey` whose placeholders
// are path parameters or allow-listed query parameters, and the query string stays out of the cache key except for
// those parameters. Options: origins, queryKeys (query params allowed in objectKey / varyBy for s3-readmodel).
import { isObject, isPublicPath, operationLocation, operationParameters, resolveLocalRef } from './lib.js';

export default (cache, options, context) => {
  if (cache === undefined) return [];
  const doc = context.document.data;
  const at = [...context.path];
  const opPath = at.slice(0, -1);
  const { path, method } = operationLocation({ path: opPath });
  const results = [];
  const report = (message, where = at) => results.push({ message, path: where });
  if (!isObject(cache)) return [{ message: '`x-courtmastr-cache` must be an object.', path: at }];
  if (method !== 'get' || !isPublicPath(path)) report('`x-courtmastr-cache` is only valid on GET operations under /public/*.');
  if (!(options.origins ?? []).includes(cache.origin)) report(`Unknown cache origin "${String(cache.origin)}" (allowed: ${(options.origins ?? []).join(', ')}).`, [...at, 'origin']);
  const varyBy = Array.isArray(cache.varyBy) ? cache.varyBy : [];
  if (cache.origin !== 's3-readmodel') {
    if (cache.objectKey !== undefined) report('`objectKey` is only meaningful with `origin: s3-readmodel`.', [...at, 'objectKey']);
    return results;
  }
  if (typeof cache.objectKey !== 'string' || !cache.objectKey.startsWith('public/')) {
    report('`origin: s3-readmodel` requires an `objectKey` under public/.', [...at, 'objectKey']);
    return results;
  }
  const queryKeys = new Set(options.queryKeys ?? []);
  const pathItem = resolveLocalRef(doc, `#/paths/${path.replace(/~/g, '~0').replace(/\//g, '~1')}`);
  const params = operationParameters(doc, pathItem, resolveLocalRef(doc, `#/paths/${path.replace(/~/g, '~0').replace(/\//g, '~1')}/${method}`));
  for (const [, name] of cache.objectKey.matchAll(/\{([^}]+)\}/g)) {
    const param = params.find((p) => p.name === name);
    if (!param) report(`objectKey placeholder {${name}} is not a parameter of this operation.`, [...at, 'objectKey']);
    else if (param.in === 'query' && !queryKeys.has(name)) report(`objectKey placeholder {${name}} is a query parameter that is not allow-listed (${[...queryKeys].join(', ')}).`, [...at, 'objectKey']);
    else if (param.in === 'query' && !varyBy.includes(`query:${name}`)) report(`objectKey uses query {${name}}, so varyBy must include "query:${name}".`, [...at, 'varyBy']);
    else if (param.in !== 'path' && param.in !== 'query') report(`objectKey placeholder {${name}} must be a path or query parameter.`, [...at, 'objectKey']);
  }
  for (const entry of varyBy) {
    if (entry === 'query') report('s3-readmodel routes drop the query string from the cache key; use "query:<name>" for allow-listed parameters only.', [...at, 'varyBy']);
    else if (typeof entry === 'string' && entry.startsWith('query:') && !queryKeys.has(entry.slice(6))) report(`"${entry}" is not an allow-listed query cache key.`, [...at, 'varyBy']);
  }
  return results;
};
