// Contrast gate rules (redesign PR 2, spec 02 section 3.1). Pure functions over contrast-scan results, so the CLI
// (`node scripts/testing/contrast-scan.mjs --gate`), the E2E gate (e2e/contrast-gate.spec.ts) and unit tests share them.
//
// A run fails when:
//   - any counted text pair is under its ratio (4.5:1, or 3:1 for large text), or
//   - any non-text pair (focus indicator, control boundary, selected marker) is under 3:1, or
//   - a page view's "not counted" elements rise above its stored baseline.
// Page views with no baseline entry are reported, not failed; `--update-baseline` records them and only lowers.

/** Key of one page view in the baseline. */
export const viewKey = (r) => `${r.page} @${r.width}`;

export const evaluateGate = (results, baseline = {}) => {
  const failures = [];
  const unbaselined = [];
  for (const r of results) {
    const key = viewKey(r);
    for (const f of r.fails ?? []) failures.push(`${key}: text ${f.fg} on ${f.bg} is ${f.ratio}:1, needs ${f.need}:1 (${f.where} "${f.sample}")`);
    for (const n of r.nonText ?? []) failures.push(`${key}: ${n.check} ${n.fg} on ${n.bg} is ${n.ratio}:1, needs 3:1 (${n.where} "${n.sample}")`);
    const count = (r.notCounted ?? []).length;
    if (!(key in baseline)) unbaselined.push(key);
    else if (count > baseline[key]) failures.push(`${key}: ${count} not-counted elements, baseline ${baseline[key]}`);
  }
  return { ok: failures.length === 0, failures, unbaselined };
};

/** The baseline after a run: new page views are added, existing ones only go down. */
export const nextBaseline = (results, baseline = {}) => {
  const next = { ...baseline };
  for (const r of results) {
    const key = viewKey(r);
    const count = (r.notCounted ?? []).length;
    next[key] = key in baseline ? Math.min(baseline[key], count) : count;
  }
  return Object.fromEntries(Object.keys(next).sort().map((k) => [k, next[k]]));
};
