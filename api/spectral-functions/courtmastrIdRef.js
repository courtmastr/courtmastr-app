// ADR-001 4.2 rule 2 (DDB section 0.4): identifiers use #/components/schemas/Id, so '#' can never reach a key.
// Applies to every string-typed (or untyped) schema property named `id`, `*Id` or (array items of) `*Ids`, and to
// every path or query parameter with such a name. A `format: uuid` string is also key-safe.
// Options: idRef (default '#/components/schemas/Id'), allow (property names that are not identifiers, e.g. trace IDs).
import { isObject } from './lib.js';

const ID_NAME = /^(id|[a-z][A-Za-z0-9]*Id)$/;
const IDS_NAME = /^[a-z][A-Za-z0-9]*Ids$/;

const isStringish = (s) => s.type === undefined || s.type === 'string' || (Array.isArray(s.type) && s.type.includes('string'));

const usesId = (schema, idRef) => {
  if (!isObject(schema)) return false;
  if (schema.$ref === idRef) return true;
  if (schema.type === 'string' && schema.format === 'uuid') return true;
  for (const key of ['oneOf', 'anyOf']) {
    const branches = schema[key];
    if (Array.isArray(branches) && branches.length > 0 && branches.every((b) => usesId(b, idRef) || (isObject(b) && b.type === 'null'))) return true;
  }
  return false;
};

export default (doc, options) => {
  const idRef = options.idRef ?? '#/components/schemas/Id';
  const allow = new Set(options.allow ?? []);
  const results = [];
  const check = (name, schema, where, what) => {
    if (allow.has(name) || !isObject(schema) || schema.$ref) {
      if (isObject(schema) && schema.$ref && schema.$ref !== idRef && ID_NAME.test(name) && !allow.has(name)) {
        results.push({ message: `${what} "${name}" references ${schema.$ref}; identifiers must use ${idRef}.`, path: where });
      }
      return;
    }
    if (ID_NAME.test(name) && isStringish(schema) && !usesId(schema, idRef)) {
      results.push({ message: `${what} "${name}" must use $ref: '${idRef}' (or format: uuid).`, path: where });
    }
    if (IDS_NAME.test(name) && (schema.type === 'array' || isObject(schema.items)) && !usesId(schema.items, idRef)) {
      results.push({ message: `${what} "${name}" items must use $ref: '${idRef}'.`, path: where });
    }
  };
  const walk = (node, where) => {
    if (Array.isArray(node)) return node.forEach((child, i) => walk(child, [...where, i]));
    if (!isObject(node)) return;
    if (isObject(node.properties)) {
      for (const [name, schema] of Object.entries(node.properties)) check(name, schema, [...where, 'properties', name], 'Property');
    }
    if (typeof node.name === 'string' && (node.in === 'path' || node.in === 'query') && isObject(node.schema)) {
      check(node.name, node.schema, [...where, 'schema'], `Parameter (${node.in})`);
    }
    for (const [key, child] of Object.entries(node)) if (typeof child === 'object') walk(child, [...where, key]);
  };
  walk(doc.paths, ['paths']);
  walk(doc.components, ['components']);
  return results;
};
