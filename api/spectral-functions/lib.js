// Shared helpers for the CourtMastr Spectral functions (api/.spectral.yaml).
// Plain ESM without dependencies, so Spectral's ruleset bundler can inline it.

export const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'patch', 'options', 'head', 'trace'];

export const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

export const isPublicPath = (path) => path === '/public' || path.startsWith('/public/');

/** Resolves a local JSON pointer ref such as '#/components/schemas/Id' against a document. */
export const resolveLocalRef = (doc, ref) => {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return undefined;
  return ref
    .slice(2)
    .split('/')
    .map((segment) => segment.replace(/~1/g, '/').replace(/~0/g, '~'))
    .reduce((node, segment) => (isObject(node) || Array.isArray(node) ? node[segment] : undefined), doc);
};

/** Follows $ref chains (unresolved document) until a non-ref node is reached. */
export const deref = (doc, node) => {
  let current = node;
  const seen = new Set();
  while (isObject(current) && typeof current.$ref === 'string' && !seen.has(current.$ref)) {
    seen.add(current.$ref);
    current = resolveLocalRef(doc, current.$ref);
  }
  return current;
};

/** Path + operation parameters of an operation, dereferenced, operation-level winning on name+in. */
export const operationParameters = (doc, pathItem, operation) => {
  const byKey = new Map();
  for (const raw of [...(pathItem?.parameters ?? []), ...(operation?.parameters ?? [])]) {
    const param = deref(doc, raw);
    if (isObject(param) && typeof param.name === 'string') byKey.set(`${param.in}:${param.name}`, param);
  }
  return [...byKey.values()];
};

/** The JSON request body schema of an operation (dereferenced one level), or undefined. */
export const jsonRequestBodySchema = (doc, operation) => {
  const body = deref(doc, operation?.requestBody);
  if (!isObject(body) || !isObject(body.content)) return undefined;
  const media = body.content['application/json'] ?? Object.values(body.content)[0];
  return isObject(media) ? deref(doc, media.schema) : undefined;
};

/** Top-level property names an object schema can carry (follows allOf/oneOf/anyOf one level). */
export const schemaPropertyNames = (doc, schema, required = false) => {
  const names = new Set();
  const visit = (node, depth) => {
    const s = deref(doc, node);
    if (!isObject(s) || depth > 4) return;
    if (required) {
      for (const name of s.required ?? []) names.add(name);
    } else if (isObject(s.properties)) {
      for (const name of Object.keys(s.properties)) names.add(name);
    }
    for (const branch of s.allOf ?? []) visit(branch, depth + 1);
    if (!required) {
      for (const branch of [...(s.oneOf ?? []), ...(s.anyOf ?? [])]) visit(branch, depth + 1);
    }
  };
  visit(schema, 0);
  return names;
};

/** Effective security of an operation: its own, else the document default. */
export const effectiveSecurity = (doc, operation) => operation?.security ?? doc?.security;

/** context.path for a function given an operation: ['paths', '/x', 'get']. */
export const operationLocation = (context) => {
  const [, path, method] = context.path;
  return { path: String(path), method: String(method) };
};
