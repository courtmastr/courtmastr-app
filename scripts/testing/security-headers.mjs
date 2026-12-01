#!/usr/bin/env node
// Issue 205 (AUD-106 on AWS): checks the security headers CloudFront adds, against security-headers.expected.json.
//   node scripts/testing/security-headers.mjs --base https://<app origin> [--slug <tournament slug>]
// Fetches the SPA shell, one public page and one API route, and fails when any expected header is missing or differs.
// Read-only GETs, no credentials. The expectation file is kept equal to the Terraform policy by
// tests/unit/security-headers.test.ts, so a drift fails in CI without a network call.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const EXPECTED_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'security-headers.expected.json');

export const loadExpected = async (file = EXPECTED_FILE) => JSON.parse(await readFile(file, 'utf8'));

/** CSP header -> Map(directive name -> value string), directive order and repeated spaces ignored. */
export const parseCsp = (header) => {
  const out = new Map();
  for (const part of String(header ?? '').split(';')) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    const name = tokens[0].toLowerCase();
    if (!out.has(name)) out.set(name, tokens.slice(1).join(' '));
  }
  return out;
};

/** Problems with one response's headers; empty when it matches. `headers` is a Headers or a plain lower-case map. */
export const checkHeaders = (headers, expected) => {
  const get = (name) => (typeof headers.get === 'function' ? headers.get(name) : headers[name]) ?? null;
  const problems = [];
  for (const [name, want] of Object.entries(expected.headers)) {
    const got = get(name);
    if (got === null) problems.push(`${name}: missing`);
    else if (got.trim() !== want) problems.push(`${name}: expected "${want}", got "${got}"`);
  }
  const csp = get('content-security-policy');
  if (csp === null) problems.push('content-security-policy: missing');
  else {
    const directives = parseCsp(csp);
    for (const directive of expected.csp.directives) {
      const [name, ...rest] = directive.split(/\s+/);
      const got = directives.get(name);
      if (got === undefined) problems.push(`content-security-policy: ${name} missing`);
      else if (got !== rest.join(' ')) problems.push(`content-security-policy: expected "${directive}", got "${name} ${got}"`);
    }
    for (const [name, first] of Object.entries(expected.csp.directivesWithEnvironmentValues)) {
      const got = directives.get(name);
      if (got === undefined) problems.push(`content-security-policy: ${name} missing`);
      else if (!got.split(/\s+/).includes(first)) problems.push(`content-security-policy: ${name} lacks ${first}`);
    }
  }
  return problems;
};

export const surfaceUrls = (base, expected, slug) => {
  const origin = String(base).replace(/\/+$/, '');
  return Object.entries(expected.surfaces).map(([surface, p]) => [surface, `${origin}${p.replace('{slug}', encodeURIComponent(slug))}`]);
};

/** Fetches every surface and checks it. Returns { ok, results: [{ surface, url, status, problems }] }. */
export const run = async ({ base, slug = 'header-check', fetchImpl = fetch, expected }) => {
  const want = expected ?? (await loadExpected());
  const results = [];
  for (const [surface, url] of surfaceUrls(base, want, slug)) {
    const res = await fetchImpl(url, { method: 'GET', redirect: 'manual' });
    const problems = checkHeaders(res.headers, want);
    if (res.status >= 500) problems.push(`HTTP ${res.status}`);
    results.push({ surface, url, status: res.status, problems });
  }
  return { ok: results.every((r) => r.problems.length === 0), results };
};

const parseArgs = (argv) => {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]?.replace(/^--/, '');
    const value = argv[i + 1];
    if (!key || value === undefined || value.startsWith('--')) throw new Error(`--${key} needs a value`);
    args[key] = value;
  }
  return args;
};

export const main = async (argv) => {
  const args = parseArgs(argv);
  if (!args.base) throw new Error('--base URL is required (the app origin, for example https://staging.courtmastr.app)');
  if (!/^https:\/\//.test(args.base)) throw new Error('--base must be an https origin: HSTS is only sent over HTTPS');
  const result = await run({ base: args.base, slug: args.slug });
  for (const r of result.results) {
    console.log(`${r.problems.length === 0 ? 'PASS' : 'FAIL'} ${r.surface} ${r.url} (HTTP ${r.status})`);
    for (const p of r.problems) console.log(`  - ${p}`);
  }
  return result.ok ? 0 : 1;
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      console.error('security-headers failed:', err instanceof Error ? err.message : err);
      process.exitCode = 1;
    },
  );
}
