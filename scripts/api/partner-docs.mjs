#!/usr/bin/env node
// Partner API reference (INT-09, #233). Builds the published partner subset of api/openapi.yaml and a static,
// script-free HTML reference (the site CSP is `script-src 'self'`, so no third-party renderer):
//   <out>/openapi.yaml, <out>/openapi.json  every operation that accepts a partner key, plus the org-admin
//                                           partner-credential routes, and only the components they reference
//   <out>/index.html                        rendered reference
// Usage: node scripts/api/partner-docs.mjs [outDir]   (default dist/developers; `npm run build` runs it)
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const METHODS = ['get', 'put', 'post', 'delete', 'patch'];

/** Operations a partner integration uses: partnerKey routes, and the credential routes the org admin runs. */
export const isPartnerOperation = (pathKey, op) =>
  (op.security ?? []).some((req) => Object.prototype.hasOwnProperty.call(req, 'partnerKey')) || pathKey.includes('/partner-credentials');

const collectRefs = (node, out) => {
  if (Array.isArray(node)) return node.forEach((n) => collectRefs(n, out));
  if (!node || typeof node !== 'object') return;
  if (typeof node.$ref === 'string' && node.$ref.startsWith('#/components/')) out.add(node.$ref);
  Object.values(node).forEach((n) => collectRefs(n, out));
};

const resolveRef = (doc, ref) => ref.slice(2).split('/').reduce((node, part) => node?.[part], doc);

/** The partner subset of the spec, with the transitive closure of referenced components. */
export const partnerSpec = (doc) => {
  const paths = {};
  for (const [pathKey, item] of Object.entries(doc.paths ?? {})) {
    const kept = {};
    for (const method of METHODS) if (item[method] && isPartnerOperation(pathKey, item[method])) kept[method] = item[method];
    if (Object.keys(kept).length > 0) paths[pathKey] = { ...(item.parameters ? { parameters: item.parameters } : {}), ...kept };
  }
  const refs = new Set();
  collectRefs(paths, refs);
  for (const scheme of ['cognitoJwt', 'partnerKey']) refs.add(`#/components/securitySchemes/${scheme}`);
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
    if (value === undefined) continue;
    (components[section] ??= {})[name] = value;
  }
  const usedTags = new Set(Object.values(paths).flatMap((item) => METHODS.flatMap((m) => item[m]?.tags ?? [])));
  return {
    openapi: doc.openapi,
    info: { ...doc.info, title: `${doc.info.title} (partner reference)` },
    servers: doc.servers,
    security: [{ partnerKey: [] }],
    tags: (doc.tags ?? []).filter((t) => usedTags.has(t.name)),
    paths,
    components,
  };
};

const esc = (value) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const anchor = (value) => String(value).replace(/[^A-Za-z0-9_-]/g, '-');
const refName = (ref) => ref.split('/').pop();

/** Minimal Markdown for spec descriptions: paragraphs, `code`, **bold**, bullet lists, ## headings. */
const md = (text) => {
  if (!text) return '';
  const inline = (s) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  const out = [];
  let list = null;
  for (const raw of String(text).split('\n')) {
    const line = raw.trimEnd();
    const bullet = /^\s*- (.*)$/.exec(line);
    if (bullet) {
      list ??= [];
      list.push(`<li>${inline(bullet[1])}</li>`);
      continue;
    }
    if (list) {
      out.push(`<ul>${list.join('')}</ul>`);
      list = null;
    }
    const heading = /^##+ (.*)$/.exec(line);
    if (heading) out.push(`<h4>${inline(heading[1])}</h4>`);
    else if (line.trim()) out.push(`<p>${inline(line)}</p>`);
  }
  if (list) out.push(`<ul>${list.join('')}</ul>`);
  return out.join('\n');
};

const typeOf = (schema) => {
  if (!schema) return '';
  if (schema.$ref) return `<a href="#schema-${anchor(refName(schema.$ref))}">${esc(refName(schema.$ref))}</a>`;
  if (schema.enum) return `enum: ${schema.enum.map((v) => `<code>${esc(v)}</code>`).join(' | ')}`;
  if (schema.anyOf || schema.oneOf) return (schema.anyOf ?? schema.oneOf).map(typeOf).join(' or ');
  if (schema.type === 'array') return `array of ${typeOf(schema.items)}`;
  const type = Array.isArray(schema.type) ? schema.type.join(' | ') : (schema.type ?? 'any');
  const facets = ['format', 'pattern', 'minimum', 'maximum', 'maxLength', 'maxItems'].filter((k) => schema[k] !== undefined).map((k) => `${k} ${esc(schema[k])}`);
  return `${esc(type)}${facets.length ? ` <span class="facet">(${facets.join(', ')})</span>` : ''}`;
};

const schemaTable = (schema) => {
  if (!schema?.properties) return `<p>${typeOf(schema)}</p>`;
  const required = new Set(schema.required ?? []);
  const rows = Object.entries(schema.properties)
    .map(([name, prop]) => `<tr><td><code>${esc(name)}</code>${required.has(name) ? ' <span class="req">required</span>' : ''}</td><td>${typeOf(prop)}</td><td>${md(prop.description)}</td></tr>`)
    .join('');
  return `<table><thead><tr><th>Field</th><th>Type</th><th>Notes</th></tr></thead><tbody>${rows}</tbody></table>`;
};

const resolveParam = (spec, p) => (p.$ref ? resolveRef(spec, p.$ref) : p);
const contentSchema = (spec, holder) => {
  const resolved = holder?.$ref ? resolveRef(spec, holder.$ref) : holder;
  return resolved?.content?.['application/json']?.schema ?? resolved?.content?.['application/problem+json']?.schema;
};

/** Static HTML reference of a (partner) spec. */
export const renderHtml = (spec) => {
  const ops = [];
  for (const [pathKey, item] of Object.entries(spec.paths)) {
    for (const method of METHODS) if (item[method]) ops.push({ pathKey, method, op: item[method] });
  }
  const byTag = new Map();
  for (const entry of ops) {
    const tag = entry.op.tags?.[0] ?? 'Other';
    if (!byTag.has(tag)) byTag.set(tag, []);
    byTag.get(tag).push(entry);
  }
  const nav = [...byTag.entries()]
    .map(([tag, list]) => `<li><strong>${esc(tag)}</strong><ul>${list.map(({ op }) => `<li><a href="#op-${anchor(op.operationId)}">${esc(op.summary ?? op.operationId)}</a></li>`).join('')}</ul></li>`)
    .join('');
  const renderOp = ({ pathKey, method, op }) => {
      const authz = op['x-courtmastr-authz'] ?? {};
      const params = (op.parameters ?? []).map((p) => resolveParam(spec, p)).filter(Boolean);
      const paramRows = params.map((p) => `<tr><td><code>${esc(p.name)}</code>${p.required ? ' <span class="req">required</span>' : ''}</td><td>${esc(p.in)}</td><td>${typeOf(p.schema)}</td><td>${md(p.description)}</td></tr>`).join('');
      const bodySchema = contentSchema(spec, op.requestBody);
      const responses = Object.entries(op.responses ?? {})
        .filter(([code]) => /^2/.test(code))
        .map(([code, r]) => {
          const schema = contentSchema(spec, r);
          const desc = (r.$ref ? resolveRef(spec, r.$ref) : r)?.description;
          return `<li><code>${esc(code)}</code> ${esc(desc ?? '')}${schema ? `: ${typeOf(schema)}` : ''}</li>`;
        })
        .join('');
      const errorsList = Object.keys(op.responses ?? {}).filter((c) => !/^2/.test(c) && c !== 'default').join(', ');
      const terms = (authz.anyOf ?? []).map((t) => `<code>${esc(t)}</code>`).join(', ');
      return `<section class="op" id="op-${anchor(op.operationId)}">
<h3><span class="method ${method}">${method.toUpperCase()}</span> <code>/v1${esc(pathKey)}</code></h3>
<p class="opid">${esc(op.summary ?? '')} <span class="facet">operationId ${esc(op.operationId)}</span></p>
${md(op.description)}
<p><strong>Access:</strong> ${terms}${authz.notes ? ` <span class="facet">${esc(authz.notes)}</span>` : ''}</p>
${paramRows ? `<table><thead><tr><th>Parameter</th><th>In</th><th>Type</th><th>Notes</th></tr></thead><tbody>${paramRows}</tbody></table>` : ''}
${bodySchema ? `<p><strong>Request body:</strong> ${typeOf(bodySchema)}</p>` : ''}
${responses ? `<p><strong>Success:</strong></p><ul>${responses}</ul>` : ''}
${errorsList ? `<p class="facet">Errors (application/problem+json): ${esc(errorsList)}</p>` : ''}
</section>`;
  };
  const opHtml = [...byTag.entries()].map(([tag, list]) => `<h2 id="tag-${anchor(tag)}">${esc(tag)}</h2>\n${list.map(renderOp).join('\n')}`).join('\n');
  const schemas = Object.entries(spec.components.schemas ?? {})
    .map(([name, schema]) => `<section class="schema" id="schema-${anchor(name)}"><h3>${esc(name)}</h3>${md(schema.description)}${schemaTable(schema)}</section>`)
    .join('\n');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>CourtMastr Partner API</title>
<style>
:root { --bg: #fbfaf7; --fg: #1d2420; --muted: #5d665f; --line: #dcd8cf; --accent: #1f6f4a; --code: #f0ede6; }
@media (prefers-color-scheme: dark) { :root { --bg: #151917; --fg: #e8ebe7; --muted: #a2aba4; --line: #2f3631; --accent: #6cc89a; --code: #222823; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.55 system-ui, -apple-system, "Segoe UI", sans-serif; }
.layout { display: grid; grid-template-columns: 280px minmax(0, 1fr); max-width: 1280px; margin: 0 auto; }
nav { position: sticky; top: 0; height: 100vh; overflow: auto; padding: 24px 16px; border-right: 1px solid var(--line); font-size: 14px; }
nav ul { list-style: none; padding-left: 0; margin: 4px 0 12px; } nav ul ul { padding-left: 10px; }
main { padding: 24px 32px 80px; min-width: 0; }
a { color: var(--accent); } code { background: var(--code); padding: 1px 5px; border-radius: 4px; font-size: 13px; word-break: break-word; }
h1 { font-size: 28px; margin: 0 0 4px; } h2 { margin-top: 48px; border-bottom: 1px solid var(--line); padding-bottom: 6px; }
.op, .schema { border-top: 1px solid var(--line); padding: 16px 0; }
.method { display: inline-block; min-width: 64px; text-align: center; font-size: 12px; font-weight: 700; padding: 2px 6px; border-radius: 4px; border: 1px solid currentColor; }
.get { color: #2a6db0; } .post { color: #1f7a4f; } .put, .patch { color: #9a6a00; } .delete { color: #b23b3b; }
.facet, .opid .facet { color: var(--muted); font-size: 13px; } .req { color: #b23b3b; font-size: 12px; }
table { border-collapse: collapse; width: 100%; margin: 8px 0; font-size: 14px; display: block; overflow-x: auto; }
th, td { text-align: left; vertical-align: top; border-bottom: 1px solid var(--line); padding: 6px 8px; } td p { margin: 0; }
@media (max-width: 800px) { .layout { display: block; } nav { position: static; height: auto; border-right: 0; border-bottom: 1px solid var(--line); } main { padding: 16px; } }
</style>
</head>
<body>
<div class="layout">
<nav><p><strong>CourtMastr Partner API</strong><br><span class="facet">v${esc(spec.info.version)}</span></p>
<p><a href="openapi.yaml">openapi.yaml</a> · <a href="openapi.json">openapi.json</a></p>
<ul><li><a href="#start">Getting started</a></li>${nav}<li><a href="#schemas">Schemas</a></li></ul></nav>
<main>
<h1>CourtMastr Partner API</h1>
<p class="facet">Version ${esc(spec.info.version)}. Generated from the OpenAPI contract; the machine-readable file is <a href="openapi.yaml">openapi.yaml</a>.</p>
<section id="start">
<h2>Getting started</h2>
<ol>
<li>An organization admin creates a key: <code>POST /v1/orgs/{orgId}/partner-credentials</code> with <code>{"name": "...", "scope": "write"}</code>. The key is shown once.</li>
<li>Send it on every call: <code>Authorization: Bearer cmk_&lt;credentialId&gt;.&lt;secret&gt;</code>. A key reaches its own organization only.</li>
<li>Sync members with <code>POST /v1/orgs/{orgId}/players/upserts</code>, keyed by your member IDs.</li>
<li>Import an event roster with <code>POST /v1/tournaments/{tournamentId}/registrations/imports</code> and <code>"mode": "upsert"</code>.</li>
<li>Find any record by your ID with <code>GET /v1/orgs/{orgId}/external-refs/{entityType}/{system}/{externalId}</code>.</li>
</ol>
<p>Each key has a quota of 600 requests per minute (429 with <code>Retry-After</code>). Writes that change match state need <code>Idempotency-Key</code>; see each operation.</p>
${md(spec.info.description?.split('## Audit findings designed out')[0])}
</section>
${opHtml}
<h2 id="schemas">Schemas</h2>
${schemas}
</main>
</div>
</body>
</html>
`;
};

const main = async () => {
  const outDir = path.resolve(ROOT, process.argv[2] ?? 'dist/developers');
  const doc = YAML.parse(await readFile(path.join(ROOT, 'api', 'openapi.yaml'), 'utf8'));
  const spec = partnerSpec(doc);
  await mkdir(outDir, { recursive: true });
  await writeFile(path.join(outDir, 'openapi.yaml'), YAML.stringify(spec, { lineWidth: 0 }));
  await writeFile(path.join(outDir, 'openapi.json'), `${JSON.stringify(spec, null, 2)}\n`);
  await writeFile(path.join(outDir, 'index.html'), renderHtml(spec));
  const count = Object.values(spec.paths).reduce((n, item) => n + METHODS.filter((m) => item[m]).length, 0);
  console.log(`partner-docs: ${count} operations, ${Object.keys(spec.components.schemas ?? {}).length} schemas -> ${path.relative(ROOT, outDir)}/`);
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error('partner-docs failed:', err);
    process.exit(1);
  });
}
