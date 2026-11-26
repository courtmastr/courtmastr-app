// ADR-001 4.2 rule 2 (SEC-09, SEC-04): every schema named Public* is closed (recursively, through $refs) and
// contains no property named email, phone, pin* or token* anywhere in its reachable tree.
// Options: forbiddenProperty (regex source, case-insensitive), prefix (default "Public").
import { isObject } from './lib.js';
import { collectOpenSchemas } from './courtmastrClosedSchema.js';

const resolveRef = (doc, ref) =>
  ref.slice(2).split('/').reduce((node, seg) => (node == null ? undefined : node[seg.replace(/~1/g, '/').replace(/~0/g, '~')]), doc);

export default (schemas, options, context) => {
  if (!isObject(schemas)) return [];
  const doc = context.document.data;
  const prefix = options.prefix ?? 'Public';
  const forbidden = new RegExp(options.forbiddenProperty ?? '^(email|phone|pin|token)', 'i');
  const results = [];
  for (const [name, schema] of Object.entries(schemas)) {
    if (!name.startsWith(prefix)) continue;
    const where = [...context.path, name];
    for (const problem of collectOpenSchemas(doc, schema, where)) {
      results.push({ message: `${name}: ${problem.message}`, path: problem.path });
    }
    const seen = new Set();
    const walk = (node, label) => {
      if (Array.isArray(node)) return node.forEach((child) => walk(child, label));
      if (!isObject(node)) return;
      if (typeof node.$ref === 'string' && node.$ref.startsWith('#/')) {
        if (seen.has(node.$ref)) return;
        seen.add(node.$ref);
        walk(resolveRef(doc, node.$ref), node.$ref.split('/').pop());
        return;
      }
      for (const [key, child] of Object.entries(node)) {
        if (key === 'properties' && isObject(child)) {
          for (const [prop, propSchema] of Object.entries(child)) {
            if (forbidden.test(prop)) results.push({ message: `${name} exposes forbidden property "${label}.${prop}" (no email, phone, pin* or token* in public schemas).`, path: where });
            walk(propSchema, `${label}.${prop}`);
          }
        } else if (key === 'required' && Array.isArray(child)) {
          for (const prop of child) if (typeof prop === 'string' && forbidden.test(prop)) results.push({ message: `${name} requires forbidden property "${label}.${prop}".`, path: where });
        } else if (typeof child === 'object') {
          walk(child, label);
        }
      }
    };
    walk(schema, name);
  }
  return results;
};
