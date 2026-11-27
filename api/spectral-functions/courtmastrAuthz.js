// ADR-001 4.2 rule 2: every operation has `x-courtmastr-authz` with known vocabulary terms and a `resource`
// template whose placeholders exist as path parameters (`{name}`) or required body properties (`{body.name}`).
// Options:
//   terms:          the authz vocabulary (spec info.description, "Security model")
//   httpOnlyPublic: terms valid only on /public/* operations
//   wsOnly:         terms valid only on WebSocket channels (never on HTTP operations)
//   scopedPrefixes: term prefixes that are scoped to a resource; they need `resource`, or `notes` that say how scope is derived
//   resourceKinds:  allowed `resource` kinds (the part before ':')
//   volunteerPrefix / volunteerScheme / userScheme: security scheme coupling
//   partnerPrefix / partnerScheme / partnerReadTerm / partnerWriteTerms / partnerResourceKinds / partnerForbiddenPaths:
//                   partner API keys (INT-02): scheme coupling, read on GET only, write on writes only, an org or
//                   tournament resource, and paths where no partner term may ever appear
import {
  isObject,
  isPublicPath,
  jsonRequestBodySchema,
  operationLocation,
  operationParameters,
  resolveLocalRef,
  schemaPropertyNames,
} from './lib.js';

const ALLOWED_KEYS = new Set(['anyOf', 'resource', 'notes', 'audit']);
const RESOURCE_RE = /^([a-z][A-Za-z]*):\{((?:body\.)?[A-Za-z][A-Za-z0-9]*)\}$/;

export default (operation, options, context) => {
  if (!isObject(operation)) return [];
  const doc = context.document.data;
  const { path } = operationLocation(context);
  const at = [...context.path, 'x-courtmastr-authz'];
  const authz = operation['x-courtmastr-authz'];
  const terms = new Set(options.terms ?? []);
  const results = [];
  const report = (message, where = at) => results.push({ message, path: where });

  if (!isObject(authz)) {
    report('Operation must declare `x-courtmastr-authz` (object with `anyOf`).', [...context.path]);
    return results;
  }
  for (const key of Object.keys(authz)) {
    if (!ALLOWED_KEYS.has(key)) report(`Unknown x-courtmastr-authz key "${key}" (allowed: ${[...ALLOWED_KEYS].join(', ')}).`, [...at, key]);
  }
  if (authz.audit !== undefined && typeof authz.audit !== 'boolean') report('`audit` must be a boolean.', [...at, 'audit']);
  if (authz.notes !== undefined && (typeof authz.notes !== 'string' || authz.notes.trim() === '')) report('`notes` must be a non-empty string.', [...at, 'notes']);

  const anyOf = authz.anyOf;
  if (!Array.isArray(anyOf) || anyOf.length === 0) {
    report('`anyOf` must be a non-empty list of authz terms.', [...at, 'anyOf']);
    return results;
  }
  const seen = new Set();
  anyOf.forEach((term, index) => {
    const where = [...at, 'anyOf', index];
    if (typeof term !== 'string' || !terms.has(term)) {
      report(`Unknown authz term "${String(term)}". Known: ${[...terms].join(', ')}.`, where);
      return;
    }
    if (seen.has(term)) report(`Duplicate authz term "${term}".`, where);
    seen.add(term);
    if ((options.wsOnly ?? []).includes(term)) report(`"${term}" is valid only on WebSocket channels.`, where);
    if ((options.httpOnlyPublic ?? []).includes(term) && !isPublicPath(path)) report(`"${term}" is valid only under /public/*.`, where);
  });
  if (isPublicPath(path) && !(anyOf.length === 1 && (options.httpOnlyPublic ?? []).includes(anyOf[0]))) {
    report(`Operations under /public/* must use exactly anyOf: [${(options.httpOnlyPublic ?? []).join(', ')}].`, [...at, 'anyOf']);
  }

  // Security scheme coupling: a volunteer term needs the volunteer scheme, any other credentialed term the user scheme.
  const schemes = new Set((Array.isArray(operation.security) ? operation.security : []).flatMap((req) => (isObject(req) ? Object.keys(req) : [])));
  const volunteerPrefix = options.volunteerPrefix ?? 'volunteer:';
  const anonymousTerms = new Set([...(options.httpOnlyPublic ?? []), ...(options.wsOnly ?? [])]);
  const credentialed = anyOf.filter((t) => typeof t === 'string' && !anonymousTerms.has(t));
  if (options.volunteerScheme && credentialed.some((t) => t.startsWith(volunteerPrefix)) && !schemes.has(options.volunteerScheme)) {
    report(`A ${volunteerPrefix}* term requires the "${options.volunteerScheme}" security scheme on this operation.`, [...context.path, 'security']);
  }
  const partnerPrefix = options.partnerPrefix ?? 'partner:';
  const isPartnerTerm = (t) => t.startsWith(partnerPrefix);
  const isUserTerm = (t) => !t.startsWith(volunteerPrefix) && !isPartnerTerm(t);
  if (options.userScheme && credentialed.some(isUserTerm) && !schemes.has(options.userScheme)) {
    report(`A non-volunteer authz term requires the "${options.userScheme}" security scheme on this operation.`, [...context.path, 'security']);
  }
  const partnerTerms = credentialed.filter(isPartnerTerm);
  if (options.partnerScheme) {
    const { method } = operationLocation(context);
    if (partnerTerms.length > 0 && !schemes.has(options.partnerScheme)) {
      report(`A ${partnerPrefix}* term requires the "${options.partnerScheme}" security scheme on this operation.`, [...context.path, 'security']);
    }
    if (schemes.has(options.partnerScheme) && partnerTerms.length === 0) {
      report(`Security scheme "${options.partnerScheme}" is accepted, but no ${partnerPrefix}* term authorizes it.`, [...context.path, 'security']);
    }
    if (partnerTerms.length > 0) {
      const isRead = String(method).toLowerCase() === 'get';
      if (partnerTerms.includes(options.partnerReadTerm) && !isRead) report(`"${options.partnerReadTerm}" is valid only on GET operations.`, [...at, 'anyOf']);
      for (const term of options.partnerWriteTerms ?? []) {
        if (partnerTerms.includes(term) && isRead) report(`"${term}" is valid only on write operations.`, [...at, 'anyOf']);
      }
      const kind = typeof authz.resource === 'string' ? authz.resource.split(':')[0] : null;
      if (!(options.partnerResourceKinds ?? []).includes(kind)) {
        report(`A ${partnerPrefix}* term needs a resource of kind ${(options.partnerResourceKinds ?? []).join(' or ')}.`, at);
      }
      const forbidden = (options.partnerForbiddenPaths ?? []).find((pattern) => new RegExp(pattern).test(path));
      if (forbidden) report(`A ${partnerPrefix}* term is never allowed on ${path} (partner keys cannot reach ${forbidden}).`, [...at, 'anyOf']);
      if (String(method).toLowerCase() === 'delete' && /^\/orgs\/\{[A-Za-z]+\}$/.test(path)) report('A partner key can never delete an organization.', [...at, 'anyOf']);
    }
  }
  for (const scheme of schemes) {
    if (scheme === options.volunteerScheme && !credentialed.some((t) => t.startsWith(volunteerPrefix))) {
      report(`Security scheme "${scheme}" is accepted, but no ${volunteerPrefix}* term authorizes it.`, [...context.path, 'security']);
    }
    if (scheme === options.userScheme && !credentialed.some(isUserTerm)) {
      report(`Security scheme "${scheme}" is accepted, but no user authz term authorizes it.`, [...context.path, 'security']);
    }
  }

  const scoped = anyOf.some((t) => typeof t === 'string' && (options.scopedPrefixes ?? []).some((prefix) => t.startsWith(prefix)));
  if (authz.resource === undefined) {
    if (scoped && authz.notes === undefined) {
      report('A resource-scoped term (org:*, tournament:*, volunteer:*) needs a `resource` template, or `notes` explaining how the scope is derived.', at);
    }
    return results;
  }

  const match = typeof authz.resource === 'string' ? RESOURCE_RE.exec(authz.resource) : null;
  if (!match) {
    report('`resource` must look like "<kind>:{<pathParam>}" or "<kind>:{body.<property>}".', [...at, 'resource']);
    return results;
  }
  const [, kind, placeholder] = match;
  if (options.resourceKinds && !options.resourceKinds.includes(kind)) {
    report(`Unknown resource kind "${kind}" (allowed: ${options.resourceKinds.join(', ')}).`, [...at, 'resource']);
  }
  const pathItem = resolveLocalRef(doc, `#/paths/${path.replace(/~/g, '~0').replace(/\//g, '~1')}`);
  if (placeholder.startsWith('body.')) {
    const property = placeholder.slice('body.'.length);
    const schema = jsonRequestBodySchema(doc, operation);
    if (!schema) report(`resource placeholder {${placeholder}} needs a JSON request body.`, [...at, 'resource']);
    else if (!schemaPropertyNames(doc, schema, true).has(property)) {
      report(`resource placeholder {${placeholder}} must be a required property of the request body.`, [...at, 'resource']);
    }
  } else {
    const pathParams = operationParameters(doc, pathItem, operation).filter((p) => p.in === 'path').map((p) => p.name);
    if (!pathParams.includes(placeholder) || !path.includes(`{${placeholder}}`)) {
      report(`resource placeholder {${placeholder}} is not a path parameter of ${path}.`, [...at, 'resource']);
    }
  }
  return results;
};
