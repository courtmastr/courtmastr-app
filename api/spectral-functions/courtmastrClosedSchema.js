// Asserts that a schema (and every object schema reachable from it) is closed: `additionalProperties: false`
// (or `unevaluatedProperties: false` when composed with allOf). Map-like objects that type their values with an
// `additionalProperties` schema are closed by construction. Used for request bodies (ADR-001 4.2 rule 2).
import { isObject } from './lib.js';

const COMPOSITIONS = ['allOf', 'oneOf', 'anyOf'];

const isObjectSchema = (s) => s.type === 'object' || (Array.isArray(s.type) && s.type.includes('object')) || isObject(s.properties);

const resolveRef = (doc, ref) => {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return undefined;
  return ref.slice(2).split('/').reduce((node, seg) => (node == null ? undefined : node[seg.replace(/~1/g, '/').replace(/~0/g, '~')]), doc);
};

export const collectOpenSchemas = (doc, root, rootPath, { inComposition = false } = {}) => {
  const problems = [];
  const visitedRefs = new Set();
  const visit = (node, where, label, composed) => {
    if (!isObject(node)) return;
    if (typeof node.$ref === 'string') {
      if (visitedRefs.has(node.$ref)) return;
      visitedRefs.add(node.$ref);
      visit(resolveRef(doc, node.$ref), where, node.$ref.split('/').pop(), composed);
      return;
    }
    if (isObjectSchema(node)) {
      const closedByAdditional = node.additionalProperties === false || isObject(node.additionalProperties);
      const closedByUnevaluated = node.unevaluatedProperties === false;
      const usesAllOf = Array.isArray(node.allOf) && node.allOf.length > 0;
      if (!closedByUnevaluated && (usesAllOf || !closedByAdditional) && !composed) {
        problems.push({
          message: usesAllOf
            ? `${label} composes allOf, so it must set \`unevaluatedProperties: false\`.`
            : `${label} must be closed (\`additionalProperties: false\`).`,
          path: where,
        });
      }
      for (const [name, child] of Object.entries(node.properties ?? {})) visit(child, where, `${label}.${name}`, false);
      if (isObject(node.additionalProperties)) visit(node.additionalProperties, where, `${label}[*]`, false);
    }
    if (isObject(node.items)) visit(node.items, where, `${label}[]`, false);
    for (const key of COMPOSITIONS) {
      // allOf branches are closed by the parent's unevaluatedProperties; oneOf/anyOf branches must each be closed.
      (node[key] ?? []).forEach((branch) => visit(branch, where, `${label}.${key}`, key === 'allOf'));
    }
  };
  visit(root, rootPath, 'schema', inComposition);
  return problems;
};

export default (schema, _options, context) => collectOpenSchemas(context.document.data, schema, [...context.path]);
