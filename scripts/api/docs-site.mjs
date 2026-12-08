#!/usr/bin/env node
// API docs site (replaces the INT-09 partner page). Builds a Stripe-style reference from api/openapi.yaml:
//   - the docs content in docs/api/ (guides, field and operation docs, examples, error hints) fills what the spec
//     leaves out; it never overrides text the spec already has,
//   - the error catalog is generated from the codes services/api throws, so it cannot drift,
//   - the published copy drops every x-courtmastr-* extension and internal note, and states who can call each
//     operation in plain words,
//   - the page is the vendored Scalar renderer (site CSP is `script-src 'self'`, so nothing loads from a CDN).
// Variants:
//   public    operations a partner key can call, plus the credential routes an org admin runs (default)
//   internal  every operation, for the QA team; never written into dist/ unless asked
// Usage: node scripts/api/docs-site.mjs [--variant public|internal] [--out dir] [--check] [--preview]
//   --check builds in memory and fails on any content error (unknown targets, invalid examples, missing docs).
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const METHODS = ['get', 'put', 'post', 'delete', 'patch'];
export const SCALAR_VERSION = '1.87.1';
const DOCS_DIR = path.join(ROOT, 'docs', 'api');

// ---------------------------------------------------------------------------------------------------------------
// Sources

const readYaml = async (file) => YAML.parse(await readFile(file, 'utf8')) ?? {};

/** Everything the site is built from. */
export const loadSources = async () => {
  const guideDir = path.join(DOCS_DIR, 'guides');
  const guideFiles = (await readdir(guideDir)).filter((f) => f.endsWith('.md')).sort();
  const guides = await Promise.all(guideFiles.map(async (f) => ({ file: f, text: await readFile(path.join(guideDir, f), 'utf8') })));
  const spec = await readYaml(path.join(ROOT, 'api', 'openapi.yaml'));
  const errorHints = await readYaml(path.join(DOCS_DIR, 'reference', 'error-hints.yaml'));
  const errors = await errorCatalog(path.join(ROOT, 'services', 'api', 'src'));
  for (const [code, message] of Object.entries(errorHints.blockers ?? {})) {
    if (!errors.some((e) => e.code === code)) errors.push({ code, statuses: [409], message });
  }
  // Codes raised through a lookup table the scan cannot read (status and detail given in error-hints.yaml).
  for (const [code, { status, detail }] of Object.entries(errorHints.raised ?? {})) {
    if (!errors.some((e) => e.code === code)) errors.push({ code, statuses: [status], message: detail });
  }
  errors.sort((a, b) => a.statuses[0] - b.statuses[0] || a.code.localeCompare(b.code));
  const srcText = (await Promise.all((await walkTs(path.join(ROOT, 'services', 'api', 'src'))).map((f) => readFile(f, 'utf8')))).join('\n');
  const unraisedDeclared = Object.keys(errorHints.raised ?? {}).filter((code) => !srcText.includes(`'${code}'`));
  return {
    spec,
    unraisedDeclared,
    errors,
    errorHints,
    site: await readYaml(path.join(DOCS_DIR, 'reference', 'site.yaml')),
    fields: await readYaml(path.join(DOCS_DIR, 'reference', 'fields.yaml')),
    operations: await readYaml(path.join(DOCS_DIR, 'reference', 'operations.yaml')),
    guides,
    changelog: await readFile(path.join(DOCS_DIR, 'CHANGELOG.md'), 'utf8'),
  };
};

// ---------------------------------------------------------------------------------------------------------------
// Error catalog: every code the API throws, with its status and message, read from the handler source.

const STATUS_OF_HELPER = { unauthorized: 401, forbidden: 403, notFound: 404, conflict: 409, unprocessable: 422, badRequest: 400 };
const STRING = String.raw`(?:'((?:[^'\\]|\\.)*)'|\x60((?:[^\x60\\]|\\.)*)\x60|"((?:[^"\\]|\\.)*)")`;
const HELPER_CALL = new RegExp(String.raw`errors\.(\w+)\(\s*'([A-Z][A-Z0-9_]+)'(?:\s*,\s*${STRING})?`, 'g');
const CTOR_CALL = new RegExp(String.raw`new ApiError\(\s*(\d{3}),\s*'([A-Z][A-Z0-9_]+)'(?:\s*,\s*\{\s*detail:\s*${STRING})?`, 'g');
// Codes the shared helpers raise without naming them at the call site.
const BUILT_IN = [
  { code: 'UNAUTHORIZED', status: 401, message: 'A valid bearer token is required.' },
  { code: 'FORBIDDEN', status: 403, message: 'The caller is not allowed to perform this operation.' },
  { code: 'NOT_FOUND', status: 404, message: 'Resource not found.' },
  { code: 'VERSION_CONFLICT', status: 412, message: 'If-Match does not match the current version.' },
  { code: 'PRECONDITION_REQUIRED', status: 428, message: 'This operation requires an If-Match header.' },
  { code: 'INTERNAL_ERROR', status: 500, message: 'Unexpected error. Quote the correlationId to support.' },
];

/** `${limit}` and `${x.join(', ')}` in a template literal become `{limit}` placeholders. */
const placeholderText = (s) =>
  s
    .replace(/\$\{([^}]*)\}/g, (_, expr) => `{${(/([A-Za-z_][\w]*)\s*(?:\.\w+\([^)]*\))*\s*$/.exec(expr.replace(/\?\?.*$/, '').trim())?.[1] ?? 'value').replace(/^.*\./, '')}}`)
    .replace(/\\'/g, "'");

const walkTs = async (dir) => {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walkTs(full)));
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.gen.ts')) out.push(full);
  }
  return out;
};

export const errorCatalog = async (srcDir) => {
  const byCode = new Map(BUILT_IN.map((e) => [e.code, { code: e.code, statuses: new Set([e.status]), messages: [e.message] }]));
  const add = (code, status, message) => {
    const entry = byCode.get(code) ?? { code, statuses: new Set(), messages: [] };
    entry.statuses.add(status);
    if (message) entry.messages.push(placeholderText(message));
    byCode.set(code, entry);
  };
  for (const file of await walkTs(srcDir)) {
    const text = await readFile(file, 'utf8');
    for (const m of text.matchAll(HELPER_CALL)) {
      const status = STATUS_OF_HELPER[m[1]];
      if (status) add(m[2], status, m[3] ?? m[4] ?? m[5]);
    }
    for (const m of text.matchAll(CTOR_CALL)) add(m[2], Number(m[1]), m[3] ?? m[4] ?? m[5]);
  }
  return [...byCode.values()]
    .map((e) => ({ code: e.code, statuses: [...e.statuses].sort(), message: [...new Set(e.messages)].sort((a, b) => a.length - b.length)[0] ?? '' }))
    .sort((a, b) => a.statuses[0] - b.statuses[0] || a.code.localeCompare(b.code));
};

// ---------------------------------------------------------------------------------------------------------------
// Spec helpers

const clone = (v) => structuredClone(v);
const refName = (ref) => ref.split('/').pop();
const resolveRef = (doc, ref) => ref.slice(2).split('/').reduce((node, part) => node?.[part.replace(/~1/g, '/').replace(/~0/g, '~')], doc);
export const operations = (spec) =>
  Object.entries(spec.paths ?? {}).flatMap(([pathKey, item]) => METHODS.filter((m) => item[m]).map((method) => ({ pathKey, method, op: item[method] })));

const collectRefs = (node, out) => {
  if (Array.isArray(node)) return node.forEach((n) => collectRefs(n, out));
  if (!node || typeof node !== 'object') return;
  if (typeof node.$ref === 'string' && node.$ref.startsWith('#/components/')) out.add(node.$ref);
  Object.values(node).forEach((n) => collectRefs(n, out));
};

/** Operations a partner integration uses: partnerKey routes, and the credential routes the org admin runs. */
export const isPartnerOperation = (pathKey, op) =>
  (op.security ?? []).some((req) => Object.prototype.hasOwnProperty.call(req, 'partnerKey')) || pathKey.includes('/partner-credentials');

/** The spec cut to the given operations, with the transitive closure of the components they reference. */
export const subsetSpec = (doc, keep) => {
  const paths = {};
  for (const [pathKey, item] of Object.entries(doc.paths ?? {})) {
    const kept = {};
    for (const method of METHODS) if (item[method] && keep(pathKey, item[method])) kept[method] = item[method];
    if (Object.keys(kept).length > 0) paths[pathKey] = { ...(item.parameters ? { parameters: item.parameters } : {}), ...kept };
  }
  const schemes = new Set();
  for (const { op } of operations({ paths })) for (const req of op.security ?? doc.security ?? []) Object.keys(req).forEach((k) => schemes.add(k));
  const refs = new Set();
  collectRefs(paths, refs);
  schemes.forEach((s) => refs.add(`#/components/securitySchemes/${s}`));
  const seen = new Set();
  const queue = [...refs];
  while (queue.length > 0) {
    const ref = queue.pop();
    if (seen.has(ref)) continue;
    seen.add(ref);
    const nested = new Set();
    collectRefs(resolveRef(doc, ref), nested);
    nested.forEach((r) => queue.push(r));
  }
  const components = {};
  for (const ref of [...seen].sort()) {
    const [, , section, name] = ref.split('/');
    const value = resolveRef(doc, ref);
    if (value !== undefined) (components[section] ??= {})[name] = value;
  }
  const usedTags = new Set(operations({ paths }).flatMap(({ op }) => op.tags ?? []));
  return { ...doc, tags: (doc.tags ?? []).filter((t) => usedTags.has(t.name)), paths, components };
};

export const variantSpec = (spec, variant) => {
  if (variant === 'internal') return clone(spec);
  if (variant === 'public') return clone(subsetSpec(spec, isPartnerOperation));
  throw new Error(`Unknown variant ${variant}`);
};

// ---------------------------------------------------------------------------------------------------------------
// Content: field docs, examples and operation docs fill what the spec leaves out.

/** Calls fn(schemaPath, propName, propSchema, parentSchema) for every property of every component schema. */
const forEachProperty = (spec, fn) => {
  const walk = (schema, where) => {
    if (!schema || typeof schema !== 'object') return;
    for (const [name, prop] of Object.entries(schema.properties ?? {})) {
      fn(where, name, prop);
      walk(prop, `${where}.${name}`);
    }
    if (schema.items) walk(schema.items, where);
    if (schema.additionalProperties && typeof schema.additionalProperties === 'object') walk(schema.additionalProperties, where);
    for (const key of ['allOf', 'anyOf', 'oneOf']) (schema[key] ?? []).forEach((s) => walk(s, where));
  };
  for (const [name, schema] of Object.entries(spec.components?.schemas ?? {})) walk(schema, name);
};

const hasExample = (s) => s && (s.example !== undefined || s.examples !== undefined);

/**
 * Applies docs/api/reference/fields.yaml and operations.yaml to a spec in place. Spec text wins; content only fills
 * gaps. Returns problems: targets that no longer exist in the full spec (drift) and examples that fail their schema.
 */
export const enrich = (spec, { fields = {}, operations: opDocs = {} }, fullSpec = spec) => {
  const problems = [];
  const byName = fields.byName ?? {};
  const bySchema = fields.bySchema ?? {};
  // Drift: every bySchema target and every operation entry must exist in the full spec.
  const fullTargets = new Set();
  forEachProperty(fullSpec, (where, name) => fullTargets.add(`${where}.${name}`));
  for (const key of Object.keys(bySchema)) if (!fullTargets.has(key)) problems.push(`fields.yaml: ${key} is not a property in the spec`);
  const allNames = new Set([...fullTargets].map((t) => t.split('.').pop()));
  for (const key of Object.keys(byName)) if (!allNames.has(key)) problems.push(`fields.yaml: byName.${key} matches no property`);
  // A stray key means a YAML slip (an unquoted comma in a flow mapping splits the text): fail instead of dropping it.
  for (const [group, entries] of [['byName', byName], ['bySchema', bySchema]]) {
    for (const [key, doc] of Object.entries(entries)) for (const k of Object.keys(doc ?? {})) if (!['description', 'example', 'replace'].includes(k)) problems.push(`fields.yaml: ${group}.${key} has unknown key "${k}"`);
  }
  // Schema-level text for the published reference. It replaces the spec's own text, which is written for maintainers.
  const schemaDocs = fields.schemas ?? {};
  for (const [name, text] of Object.entries(schemaDocs)) {
    if (!fullSpec.components?.schemas?.[name]) problems.push(`fields.yaml: schemas.${name} is not a schema in the spec`);
    else if (spec.components?.schemas?.[name]) spec.components.schemas[name].description = String(text).trim();
  }
  for (const [id, doc] of Object.entries(opDocs)) {
    for (const k of Object.keys(doc ?? {})) if (!['description', 'replaceDescription', 'request', 'requestSummary', 'response'].includes(k)) problems.push(`operations.yaml: ${id} has unknown key "${k}"`);
  }
  // A new operation description belongs in api/openapi.yaml (the contract); this file only replaces maintainer text.
  for (const [id, doc] of Object.entries(opDocs)) if (doc?.description && !doc.replaceDescription) problems.push(`operations.yaml: ${id} description belongs in api/openapi.yaml (or set replaceDescription)`);
  const fullOps = new Set(operations(fullSpec).map(({ op }) => op.operationId));
  for (const id of Object.keys(opDocs)) if (!fullOps.has(id)) problems.push(`operations.yaml: ${id} is not an operationId`);

  const validator = exampleValidator(fullSpec);
  forEachProperty(spec, (where, name, prop) => {
    const doc = { ...(byName[name] ?? {}), ...(bySchema[`${where}.${name}`] ?? {}) };
    if (doc.description && (!prop.description || doc.replace)) prop.description = doc.description.trim();
    if (!hasExample(prop) && doc.example !== undefined) {
      const error = validator(prop, doc.example);
      if (error) {
        // A generic byName example may not fit every schema (an enum, a pattern); only a targeted one must.
        if (bySchema[`${where}.${name}`]?.example !== undefined) problems.push(`fields.yaml: ${where}.${name} example ${error}`);
      } else prop.examples = [doc.example];
    }
  });

  for (const { op } of operations(spec)) {
    const doc = opDocs[op.operationId];
    if (!doc) continue;
    if (doc.description && (!op.description || doc.replaceDescription)) op.description = doc.description.trim();
    if (doc.request !== undefined) {
      const media = op.requestBody?.content?.['application/json'];
      if (!media) problems.push(`operations.yaml: ${op.operationId} has a request example but no JSON request body`);
      else {
        const error = validator(media.schema, doc.request);
        if (error) problems.push(`operations.yaml: ${op.operationId} request example ${error}`);
        else media.examples = { example: { summary: doc.requestSummary ?? 'Example request', value: doc.request } };
      }
    }
    if (doc.response !== undefined) {
      const [status, response] = Object.entries(op.responses ?? {}).find(([code]) => /^2/.test(code)) ?? [];
      const resolved = response?.$ref ? resolveRef(fullSpec, response.$ref) : response;
      const media = resolved?.content?.['application/json'];
      if (!media) problems.push(`operations.yaml: ${op.operationId} has a response example but no JSON ${status ?? '2xx'} response`);
      else {
        const error = validator(media.schema, doc.response);
        if (error) problems.push(`operations.yaml: ${op.operationId} response example ${error}`);
        else if (response.$ref) {
          op.responses[status] = { ...clone(resolved), content: { ...resolved.content, 'application/json': { ...media, examples: { example: { summary: 'Example response', value: doc.response } } } } };
        } else media.examples = { example: { summary: 'Example response', value: doc.response } };
      }
    }
  }
  return problems;
};

/** Validates a value against a schema of the spec; returns an error string or null. */
export const exampleValidator = (spec) => {
  const ajv = new Ajv2020({ strict: false, allErrors: false, validateFormats: true });
  addFormats(ajv);
  ajv.addKeyword({ keyword: 'discriminator' });
  ajv.addSchema({ $id: 'courtmastr-spec', components: spec.components }, 'courtmastr-spec');
  const rewrite = (node) => {
    if (Array.isArray(node)) return node.map(rewrite);
    if (!node || typeof node !== 'object') return node;
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      if (k === '$ref' && typeof v === 'string' && v.startsWith('#/')) out[k] = `courtmastr-spec${v}`;
      else if (k === 'example' || k === 'examples' || k === 'xml' || k === 'externalDocs') continue;
      else out[k] = rewrite(v);
    }
    return out;
  };
  return (schema, value) => {
    if (!schema) return 'has no schema';
    const validate = ajv.compile(rewrite(schema));
    if (validate(value)) return null;
    const e = validate.errors?.[0];
    return `fails the schema at ${e?.instancePath || '/'}: ${e?.message}`;
  };
};

// ---------------------------------------------------------------------------------------------------------------
// Publishing: internal notes out, plain-words access rules in.

/** Ticket IDs, owner names and design-doc references are internal; the published text drops them. */
export const cleanText = (text) =>
  String(text)
    .replace(/\s*\((?:[^()]*\b(?:RamC|ADR-\d+|DDB section|section \d)[^()]*)\)/g, '')
    .replace(/\s*\((?:[A-Z]{1,6}-\d+[a-z]?(?:\/\d+)?(?:\s*(?:,|and|\/)\s*(?:[A-Z]{1,6}-)?\d+[a-z]?)*)(?:[;,]\s*[^()]*)?\)/g, '')
    .replace(/\s*\(slice \d+[a-z]?\)/g, '')
    .replace(/\s*\((?:spec \d+[^()]*|O\d+)\)/g, '')
    .replace(/\s*Flat and closed rather than an allOf[^.]*\./g, '')
    .replace(/Served directly from S3 through CloudFront \(no Lambda\)\./g, 'Served from the CDN.')
    .replace(/\s*Replaces public-snapshots\/[^\s]+\./g, '')
    .replace(/venue-day ledger/g, 'venue-day schedule')
    .replace(/ledger version/g, 'venue-day version')
    .replace(/one ledger command/g, 'one change')
    .replace(/ledger commands/g, 'schedule changes')
    .replace(/(?:the )?public read models/g, 'the public pages')
    .replace(/the read models/g, 'the public pages')
    .replace(/server-owned membership items/g, 'memberships')
    .replace(/,\s*[A-Z]{2,6}-\d+[a-z]?\)/g, ')')
    .replace(/\b(?:SEC|INT|ARCH|PD|QA|TO|API|CP)-\d+[a-z]?(?:\/\d+)?:\s*/g, '')
    .replace(/the x-courtmastr-authz requirement/g, "the operation's access rule")
    .replace(/\bx-courtmastr-[\w-]+/g, 'the access rules')
    .replace(/[ \t]+\./g, '.')
    .replace(/[ \t]{2,}/g, ' ');

const TERM_TEXT = {
  public: 'No authentication',
  'public-ticket': 'A live-scores ticket',
  authenticated: 'Any signed-in user',
  self: 'The signed-in user, for their own record',
  'platform:admin': 'CourtMastr platform admin',
  'org:admin': 'Organization admin',
  'org:organizer': 'Organization organizer',
  'tournament:organizer': 'Tournament organizer',
  'tournament:scorekeeper': 'Tournament scorekeeper',
  'tournament:checkin': 'Tournament check-in staff',
  'volunteer:scorekeeper': 'Scorekeeper PIN session',
  'volunteer:checkin': 'Check-in PIN session',
  'volunteer:kiosk': 'Check-in kiosk session',
  'partner:read': 'Partner key (any scope)',
  'partner:sync': 'Partner key with `sync` or `manage` scope',
  'partner:manage': 'Partner key with `manage` scope',
};

/** "Who can call" in plain words. The public site omits platform-admin access, which is not offered to partners. */
export const accessText = (authz, variant) => {
  const terms = (authz?.anyOf ?? []).map((t) => (typeof t === 'string' ? t : Object.keys(t)[0])).filter((t) => variant === 'internal' || t !== 'platform:admin');
  return [...new Set(terms.map((t) => TERM_TEXT[t] ?? t))];
};

const rateText = (rl) => {
  if (!rl) return null;
  const words = { credential: 'credential', ip: 'IP address', sub: 'user', session: 'volunteer session', tournament: 'tournament' };
  const per = `per ${String(rl.key).split('+').map((k) => words[k] ?? k).join(' and ')}`;
  const what = rl.counts === 'failures' ? 'failed attempts' : 'requests';
  return `${rl.limit} ${what} per ${rl.windowSeconds} seconds ${per}`;
};

const stripExtensions = (node) => {
  if (Array.isArray(node)) return node.forEach(stripExtensions);
  if (!node || typeof node !== 'object') return;
  for (const key of Object.keys(node)) {
    if (key.startsWith('x-courtmastr')) delete node[key];
    else stripExtensions(node[key]);
  }
};

const cleanDescriptions = (node) => {
  if (Array.isArray(node)) return node.forEach(cleanDescriptions);
  if (!node || typeof node !== 'object') return;
  for (const [key, value] of Object.entries(node)) {
    if ((key === 'description' || key === 'summary') && typeof value === 'string') node[key] = cleanText(value);
    else cleanDescriptions(value);
  }
};

const errorSection = (errors, hints) => {
  const groups = new Map();
  for (const e of errors) {
    const status = e.statuses[0];
    if (!groups.has(status)) groups.set(status, []);
    groups.get(status).push(e);
  }
  const cell = (s) => String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ');
  const parts = ['## Error codes', '', 'Every error response carries a stable `code`. Match on `code`, never on `detail` or `title`, which may be reworded. The `detail` text below is what the API sends today; `{name}` marks a value filled in at run time.', ''];
  for (const [status, list] of [...groups.entries()].sort((a, b) => a[0] - b[0])) {
    parts.push(`### ${status} ${STATUS_TITLES[status] ?? ''}`.trimEnd(), '', '| Code | Detail | What to do |', '|---|---|---|');
    for (const e of list) {
      const also = e.statuses.length > 1 ? ` (also ${e.statuses.slice(1).join(', ')})` : '';
      parts.push(`| \`${e.code}\`${also} | ${cell(e.message)} | ${cell(hints[e.code] ?? DEFAULT_HINTS[status] ?? '')} |`);
    }
    parts.push('');
  }
  return parts.join('\n');
};

const STATUS_TITLES = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 409: 'Conflict', 412: 'Precondition Failed', 422: 'Unprocessable Content', 428: 'Precondition Required', 429: 'Too Many Requests', 500: 'Internal Server Error', 501: 'Not Implemented', 503: 'Service Unavailable' };
const DEFAULT_HINTS = {
  400: 'Fix the request. `errors[]` points at the field.',
  401: 'Send a valid, unexpired token or key.',
  403: 'Use a credential with the required role or scope.',
  404: 'Check the ID. It may be deleted or belong to another organization.',
  409: 'Read the resource again, then retry or resolve the conflict.',
  412: 'Read the resource again and retry with the new version.',
  422: 'Fix the value named in `detail`, then retry.',
  428: 'Send the header named in `detail`.',
  429: 'Wait for `Retry-After` seconds, then retry.',
  500: 'Retry with backoff. If it persists, send the `correlationId` to support.',
  501: 'Not available yet.',
  503: 'Retry with backoff.',
};

/** The Markdown that becomes the "Introduction" of the site: guides, error codes, changelog. */
export const guidesMarkdown = ({ guides, errors, errorHints, changelog }, variant) => {
  const parts = [];
  for (const { file, text } of guides) {
    const internalOnly = /^<!--\s*variant:\s*internal\s*-->/m.test(text);
    if (internalOnly && variant !== 'internal') continue;
    parts.push(text.replace(/^<!--[^]*?-->\s*/gm, '').trim().replace(/\{\{errorCodes\}\}/, () => errorSection(errors, errorHints?.hints ?? {})));
    if (!file) throw new Error('guide without a file name');
  }
  parts.push(changelog.replace(/^# /m, '## ').trim());
  return parts.join('\n\n');
};

/** JSON blocks in guides marked `<!-- validate: operationId -->` must pass that operation's request schema. */
export const checkGuideExamples = (guides, spec) => {
  const problems = [];
  const validator = exampleValidator(spec);
  const byId = new Map(operations(spec).map(({ op }) => [op.operationId, op]));
  for (const { file, text } of guides) {
    for (const m of text.matchAll(/<!--\s*validate:\s*(\w+)\s*-->\s*```json\n([^]*?)```/g)) {
      const op = byId.get(m[1]);
      const schema = op?.requestBody?.content?.['application/json']?.schema;
      if (!schema) {
        problems.push(`${file}: ${m[1]} has no JSON request body`);
        continue;
      }
      let value;
      try {
        value = JSON.parse(m[2]);
      } catch (err) {
        problems.push(`${file}: ${m[1]} example is not JSON (${err.message})`);
        continue;
      }
      const error = validator(schema, value);
      if (error) problems.push(`${file}: ${m[1]} example ${error}`);
    }
  }
  return problems;
};

/** The published spec: internal extensions out, access rules in words, guides as the introduction. */
export const publishSpec = (sources, variant) => {
  const full = clone(sources.spec);
  const spec = variantSpec(full, variant);
  const problems = enrich(spec, sources, full);
  problems.push(...checkGuideExamples(sources.guides, full));
  const blockerCodes = sources.spec.components?.schemas?.AssignmentBlocker?.properties?.code?.enum ?? [];
  const blockerText = sources.errorHints?.blockers ?? {};
  for (const code of blockerCodes) if (!blockerText[code]) problems.push(`error-hints.yaml: blockers.${code} has no text`);
  for (const code of sources.unraisedDeclared ?? []) problems.push(`error-hints.yaml: raised.${code} does not appear in services/api/src`);
  const thrown = new Set(sources.errors.map((e) => e.code));
  for (const code of Object.keys(sources.errorHints?.hints ?? {})) if (!thrown.has(code)) problems.push(`error-hints.yaml: ${code} is not an error code the API raises`);
  const site = sources.site ?? {};
  for (const { op } of operations(spec)) {
    const notes = [];
    const who = accessText(op['x-courtmastr-authz'], variant);
    if (who.length > 0) notes.push(`**Who can call:** ${who.join(', ')}.`);
    const rate = rateText(op['x-courtmastr-rate-limit']);
    if (rate) notes.push(`**Rate limit:** ${rate}, on top of the account limits.`);
    const cache = op['x-courtmastr-cache'];
    if (cache?.maxAgeSeconds !== undefined) notes.push(`**Caching:** served from the CDN and cached for up to ${cache.maxAgeSeconds} seconds${cache.staleWhileRevalidateSeconds ? `; a copy up to ${cache.staleWhileRevalidateSeconds} seconds older may be served while it refreshes` : ''}.`);
    if (variant === 'public') {
      const known = new Set(Object.keys(spec.components.securitySchemes ?? {}));
      op.security = (op.security ?? spec.security ?? []).filter((req) => Object.keys(req).every((k) => known.has(k)));
    }
    op.description = [op.description?.trim(), notes.join('\n\n')].filter(Boolean).join('\n\n');
  }
  delete spec['x-websocket'];
  stripExtensions(spec);
  cleanDescriptions(spec);
  for (const [name, text] of Object.entries(site.securitySchemes ?? {})) if (spec.components.securitySchemes?.[name]) spec.components.securitySchemes[name].description = text.trim();
  const tagText = site.tags ?? {};
  spec.tags = (spec.tags ?? []).map((t) => ({ ...t, description: (tagText[t.name] ?? t.description ?? '').trim() }));
  const tagNames = new Set(spec.tags.map((t) => t.name));
  spec['x-tagGroups'] = (site.tagGroups ?? [])
    .map((g) => ({ name: g.name, tags: g.tags.filter((t) => tagNames.has(t)) }))
    .filter((g) => g.tags.length > 0);
  const grouped = new Set(spec['x-tagGroups'].flatMap((g) => g.tags));
  const ungrouped = spec.tags.map((t) => t.name).filter((t) => !grouped.has(t));
  if (ungrouped.length > 0) problems.push(`site.yaml: tags not in any tagGroup: ${ungrouped.join(', ')}`);
  spec.info = {
    title: variant === 'internal' ? 'CourtMastr API (internal, full reference)' : 'CourtMastr API',
    version: spec.info.version,
    summary: site.summary?.trim(),
    description: guidesMarkdown(sources, variant),
    contact: site.contact,
    license: spec.info.license,
  };
  spec.servers = site.servers ?? spec.servers;
  delete spec.security;
  spec.security = variant === 'public' ? [{ partnerKey: [] }, { cognitoJwt: [] }] : [{ cognitoJwt: [] }];
  return { spec, problems };
};

/** Coverage of the published spec: what still has no description or example. */
export const coverage = (spec) => {
  const ops = operations(spec);
  let fields = 0;
  const undocumented = [];
  forEachProperty(spec, (where, name, prop) => {
    fields += 1;
    if (!prop.description && !(prop.$ref && Object.keys(prop).length === 1)) undocumented.push(`${where}.${name}`);
  });
  const thinOps = ops.filter(({ op }) => (op.description ?? '').split('**Who can call:**')[0].trim().length < 40).map(({ op }) => op.operationId);
  const noRequestExample = ops.filter(({ op }) => op.requestBody?.content?.['application/json'] && !op.requestBody.content['application/json'].examples).map(({ op }) => op.operationId);
  return { operations: ops.length, fields, undocumented, thinOps, noRequestExample, internalTerms: internalTerms(spec) };
};

/** Words that only make sense inside the codebase. The public reference must not contain them. */
export const INTERNAL_TERMS = /brackets-manager|DynamoDB|Firestore|Lambda|read model|key paths?|membership items?|\bspec \d+|\(O\d+\)|\b(?:SEC|INT|ARCH|COR|CP|QA|PD)-\d+|adapter over|ledger|allOf|owner decision|migrat/;

export const internalTerms = (spec) => {
  const found = [];
  const walk = (node, path) => {
    if (Array.isArray(node)) return node.forEach((v, i) => walk(v, `${path}[${i}]`));
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if ((key === 'description' || key === 'summary') && typeof value === 'string') {
        const hit = value.match(INTERNAL_TERMS);
        if (hit) found.push(`${path} ("${hit[0]}")`);
      } else if (path !== '' || key !== 'info') walk(value, path ? `${path}.${key}` : key);
    }
  };
  walk(spec, '');
  return found;
};

// ---------------------------------------------------------------------------------------------------------------
// Page

const esc = (value) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export const renderIndex = ({ title, description, variant }) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
${variant === 'internal' ? '<meta name="robots" content="noindex, nofollow">\n' : ''}<link rel="icon" href="/favicon.ico">
<link rel="stylesheet" href="./site.css">
</head>
<body>
<noscript><p>This reference needs JavaScript. The contract is also available as <a href="./openapi.yaml">openapi.yaml</a> and <a href="./openapi.json">openapi.json</a>.</p></noscript>
<div id="app"></div>
<script src="./scalar-${SCALAR_VERSION}.js"></script>
<script src="./init.js"></script>
</body>
</html>
`;

/** Scalar configuration. The current host's API is the default server, so "Try it" calls the environment you are on. */
export const renderInit = ({ servers, variant }) => `// Generated by scripts/api/docs-site.mjs.
(function () {
  var known = ${JSON.stringify(servers)};
  var here = { url: window.location.origin + '/v1', description: 'This environment' };
  var servers = known.some(function (s) { return s.url === here.url; })
    ? known.slice().sort(function (a, b) { return (b.url === here.url) - (a.url === here.url); })
    : [here].concat(known);
  window.Scalar.createApiReference('#app', {
    url: './openapi.json',
    servers: servers,
    withDefaultFonts: false,
    telemetry: false,
    showDeveloperTools: 'never',
    agent: { disabled: true },
    hideClientButton: true,
    documentDownloadType: 'both',
    defaultHttpClient: { targetKey: 'shell', clientKey: 'curl' },
    hiddenClients: {
      c: true, clojure: true, csharp: ['restsharp'], dart: true, fsharp: true, http: true, java: ['asynchttp', 'nethttp', 'unirest'],
      js: ['axios', 'jquery', 'ofetch', 'xhr'], julia: true, kotlin: true, node: ['axios', 'ofetch'], objc: true, ocaml: true,
      php: true, ruby: true, powershell: true, python: ['aiohttp', 'httpx_async', 'httpx_sync'], r: true, rust: true,
      shell: ['httpie', 'wget'], swift: true
    },
    authentication: { preferredSecurityScheme: ${JSON.stringify(variant === 'public' ? 'partnerKey' : 'cognitoJwt')} },
    persistAuth: false,
    defaultOpenAllTags: false,
    theme: 'none'
  });
})();
`;

const SITE_CSS = `/* CourtMastr skin for the Scalar reference (brand "C · Scoreboard"). */
:root { --scalar-font: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; --scalar-font-code: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.light-mode {
  --scalar-color-1: #16201b; --scalar-color-2: #3f4a44; --scalar-color-3: #6b756f; --scalar-color-accent: #1f6f4a;
  --scalar-background-1: #ffffff; --scalar-background-2: #f6f7f4; --scalar-background-3: #eceee8; --scalar-background-accent: #1f6f4a1a;
  --scalar-border-color: #e1e4dc;
}
.dark-mode {
  --scalar-color-1: #eef1ed; --scalar-color-2: #bcc4be; --scalar-color-3: #8a948d; --scalar-color-accent: #6cc89a;
  --scalar-background-1: #111513; --scalar-background-2: #181d1a; --scalar-background-3: #212723; --scalar-background-accent: #6cc89a1f;
  --scalar-border-color: #2a312d;
}
.light-mode .sidebar, .dark-mode .sidebar { --scalar-sidebar-color-active: var(--scalar-color-accent); }
/* Tables: wrap between words only; error codes stay on one line. */
.markdown th, .markdown td { word-break: normal !important; overflow-wrap: normal !important; hyphens: none; }
.markdown td code { overflow-wrap: anywhere !important; }
.markdown td:first-child code { white-space: nowrap; }
`;

// ---------------------------------------------------------------------------------------------------------------
// Main

export const build = async ({ variant = 'public', outDir, check = false, preview = false } = {}) => {
  const sources = await loadSources();
  const { spec, problems } = publishSpec(sources, variant);
  const cov = coverage(spec);
  if (variant === 'public') {
    // The public site is held to the full bar: every field and operation documented, every request has an example.
    if (cov.undocumented.length) problems.push(`undocumented fields (${cov.undocumented.length}): ${cov.undocumented.slice(0, 20).join(', ')}`);
    if (cov.thinOps.length) problems.push(`operations without a description (${cov.thinOps.length}): ${cov.thinOps.join(', ')}`);
    if (cov.noRequestExample.length) problems.push(`requests without an example (${cov.noRequestExample.length}): ${cov.noRequestExample.join(', ')}`);
    if (cov.internalTerms.length) problems.push(`internal wording in published text (${cov.internalTerms.length}): ${cov.internalTerms.slice(0, 20).join(', ')}`);
  }
  const text = JSON.stringify(spec);
  if (/x-courtmastr/.test(text)) problems.push('an x-courtmastr extension survived publishing');
  if (problems.length > 0 && preview) console.warn(`docs-site (${variant}) preview, ${problems.length} problem(s) ignored:\n- ${problems.join('\n- ')}`);
  if (problems.length > 0 && !preview) {
    const err = new Error(`docs-site (${variant}): ${problems.length} problem(s)\n- ${problems.join('\n- ')}`);
    err.problems = problems;
    throw err;
  }
  if (!check) {
    await mkdir(outDir, { recursive: true });
    const scalar = (await readFile(path.join(ROOT, 'vendor', 'scalar-api-reference', 'standalone.js'), 'utf8')).replace(/\n\/\/# sourceMappingURL=.*\s*$/, '\n');
    await Promise.all([
      writeFile(path.join(outDir, 'openapi.json'), `${JSON.stringify(spec, null, 2)}\n`),
      writeFile(path.join(outDir, 'openapi.yaml'), YAML.stringify(spec, { lineWidth: 0 })),
      writeFile(path.join(outDir, 'index.html'), renderIndex({ title: spec.info.title, description: spec.info.summary ?? '', variant })),
      writeFile(path.join(outDir, 'init.js'), renderInit({ servers: spec.servers ?? [], variant })),
      writeFile(path.join(outDir, 'site.css'), SITE_CSS),
      writeFile(path.join(outDir, `scalar-${SCALAR_VERSION}.js`), scalar),
    ]);
  }
  return { spec, coverage: cov };
};

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const variant = flag('--variant') ?? 'public';
  const outDir = path.resolve(flag('--out') ?? (variant === 'public' ? path.join(ROOT, 'dist', 'developers') : path.join(ROOT, 'dist-docs-internal')));
  const check = args.includes('--check');
  // --preview writes the site even with content problems, for local iteration only. CI and `npm run build` never pass it.
  const preview = args.includes('--preview');
  build({ variant, outDir, check, preview })
    .then(({ spec, coverage: cov }) => {
      const where = check ? 'checked' : `-> ${path.relative(ROOT, outDir)}/`;
      console.log(`docs-site (${variant}): ${cov.operations} operations, ${Object.keys(spec.components.schemas ?? {}).length} schemas, ${cov.fields - cov.undocumented.length}/${cov.fields} fields documented, ${cov.operations - cov.thinOps.length}/${cov.operations} operations described ${where}`);
    })
    .catch((err) => {
      console.error(err.message);
      process.exitCode = 1;
    });
}
