#!/usr/bin/env node
// Token guard (redesign PR 2). Counts style literals that should be design tokens, per file and per kind, and fails
// when any file has more than its own baseline, or a file outside the baseline has any. One file removing a literal
// cannot pay for another adding one.
//   node scripts/testing/token-scan.mjs            check against scripts/testing/token-scan.baseline.json
//   node scripts/testing/token-scan.mjs --update   rewrite the baseline; refuses to raise any number (records
//                                                  today's counts only when no baseline file exists yet)
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const BASELINE = join(ROOT, 'scripts/testing/token-scan.baseline.json');

/** Directory, and the file extensions scanned under it. */
export const SCAN_ROOTS = [
  ['src', ['.vue', '.scss']],
  ['apps/mobile/src', ['.vue', '.css']],
];
/** Generated token outputs: the literals live there on purpose. */
export const EXCLUDED = new Set(['src/styles/tokens.css', 'apps/mobile/src/theme/tokens.gen.css']);

export const KINDS = {
  hex: /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b/g,
  rgb: /\brgba?\((?!\s*var\()/g,
  fontSize: /font-size\s*:\s*-?[\d.]+(?:px|rem)\b/g,
  radius: /border-radius\s*:[^;"'}\n]*?\d+px/g,
  shadow: /box-shadow\s*:(?!\s*(?:none|inherit|unset|initial)\b)(?!\s*var\(--cm-[a-z0-9-]+\)\s*(?:[;"'}\n]|$))\s*[^;"'}\n]+/g,
  gradient: /\b(?:linear|radial|conic|repeating-linear|repeating-radial)-gradient\(/g,
};

/** Blanks out comments (keeping newlines so line numbers hold): block, HTML, and // line comments. */
export const stripComments = (source) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[\s;{}])\/\/[^\n]*/g, (m, lead) => lead + ' '.repeat(m.length - lead.length));

/** Every literal in one file's source: { kind, line, text }. */
export const findLiterals = (source) => {
  const clean = stripComments(source);
  const found = [];
  for (const [kind, pattern] of Object.entries(KINDS)) {
    for (const m of clean.matchAll(pattern)) {
      const line = clean.slice(0, m.index).split('\n').length;
      found.push({ kind, line, text: m[0].trim().slice(0, 80) });
    }
  }
  return found.sort((a, b) => a.line - b.line);
};

/** Count per kind, leaving out zeros. */
export const countKinds = (literals) => {
  const counts = {};
  for (const l of literals) counts[l.kind] = (counts[l.kind] ?? 0) + 1;
  return counts;
};

/**
 * Compares current per-file counts with the baseline. Returns the violations: a file over its own baseline for a kind,
 * or a file that is not in the baseline at all and has literals.
 */
export const compare = (current, baseline) => {
  const violations = [];
  for (const [file, counts] of Object.entries(current)) {
    const allowed = baseline[file] ?? {};
    for (const [kind, n] of Object.entries(counts)) {
      const max = allowed[kind] ?? 0;
      if (n > max) violations.push({ file, kind, count: n, allowed: max });
    }
  }
  return violations;
};

/** The baseline --update would write, or the violations that stop it (it never raises a number). */
export const nextBaseline = (current, baseline) => {
  const violations = compare(current, baseline);
  if (violations.length) return { violations };
  const sorted = Object.fromEntries(Object.keys(current).sort().map((f) => [f, current[f]]));
  return { baseline: sorted };
};

const walk = (dir, exts, out) => {
  let entries = [];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) walk(full, exts, out);
    else if (exts.some((x) => e.name.endsWith(x))) out.push(full);
  }
  return out;
};

export const scanRepo = (root = ROOT) => {
  const current = {};
  const literals = {};
  for (const [dir, exts] of SCAN_ROOTS) {
    for (const full of walk(join(root, dir), exts, [])) {
      const rel = relative(root, full).split(sep).join('/');
      if (EXCLUDED.has(rel)) continue;
      const found = findLiterals(readFileSync(full, 'utf8'));
      if (!found.length) continue;
      current[rel] = countKinds(found);
      literals[rel] = found;
    }
  }
  return { current, literals };
};

const main = () => {
  const update = process.argv.includes('--update');
  const { current, literals } = scanRepo();
  let baseline = null;
  try { baseline = JSON.parse(readFileSync(BASELINE, 'utf8')).files ?? {}; } catch { baseline = null; }
  // First run only: no baseline file yet, so --update records today's counts.
  const first = baseline === null;
  if (first && !update) { console.error('[tokens:scan] no baseline; run with --update once.'); process.exit(1); }
  const totals = {};
  for (const counts of Object.values(current)) for (const [k, n] of Object.entries(counts)) totals[k] = (totals[k] ?? 0) + n;

  const report = (violations) => {
    console.error(`[tokens:scan] ${violations.length} file/kind pair(s) over the baseline. Use a var(--cm-*) token instead:`);
    for (const v of violations) {
      console.error(`  ${v.file}: ${v.kind} ${v.count} (allowed ${v.allowed})`);
      for (const l of literals[v.file].filter((x) => x.kind === v.kind)) console.error(`    ${v.file}:${l.line}  ${l.text}`);
    }
  };

  if (update) {
    const next = first ? { baseline: Object.fromEntries(Object.keys(current).sort().map((f) => [f, current[f]])) } : nextBaseline(current, baseline);
    if (next.violations) {
      report(next.violations);
      console.error('[tokens:scan] --update never raises a count. Remove the new literals first.');
      process.exit(1);
    }
    writeFileSync(BASELINE, `${JSON.stringify({ $comment: 'Per-file literal counts. Lower only: node scripts/testing/token-scan.mjs --update', totals, files: next.baseline }, null, 2)}\n`);
    console.log(`[tokens:scan] baseline written: ${JSON.stringify(totals)}`);
    return;
  }
  const violations = compare(current, baseline);
  if (violations.length) { report(violations); process.exit(1); }
  console.log(`[tokens:scan] ok, ${Object.keys(current).length} files at or under baseline. Totals ${JSON.stringify(totals)}`);
};

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
