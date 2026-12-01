#!/usr/bin/env node
// Acceptance report (spec 07 section 7): one document from the rehearsal and migration outputs of one staged commit.
//
//   node scripts/testing/acceptance-report.mjs --out DIR
//        --a-fresh FILE --a-migrated FILE --b-fresh FILE --b-migrated FILE      (rehearsal result.json, or its folder)
//        --transform FILE         (migrate transform report.json: totals, rejects, warnings, validation, people,
//                                  calendar breaks {past: {code: count}, future: [{matchId, code}]})
//        --parity FILE            (migrate parity --out JSON)
//        [--latency FILE]...      (live-latency.mjs JSON; repeat the flag for screens and viewers runs)
//        [--manual FILE]          (JSON: table, ranBy, reconciliations, idleCost, calendarStaffDelayMs,
//                                  publicPageMs, owners {step: owner}); a missing entry reads "not recorded"
//        [--date YYYY-MM-DD]
//
// Writes `<out>/acceptance-<commit>.md`. Refuses when the four rehearsal results do not name one commit, and when
// --out is inside this repository (the repository is public; the report goes to the project files).
// The header reads "incomplete" and lists why while any check failed or a required value was not recorded.
// Counts and ids only: rehearsal "observed" values, emails, names and phones never reach the report. Expectations
// and gap reasons are fixed strings in the rehearsal scripts.
import { existsSync, realpathSync, statSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const GATES = { liveP95Ms: 2000, liveMaxMs: 5000, publicPageMs: 5000 };

export const FIXED_LINES = {
  pastDayAttendance: 'Past-day attendance: checked on the item set, not read back.',
  reminders: ['Reset the admin and organizer passwords once production is live.'],
};

const RUNS = [
  ['a-fresh', 'Rehearsal A', 'fresh'],
  ['a-migrated', 'Rehearsal A', 'migrated'],
  ['b-fresh', 'Rehearsal B', 'fresh'],
  ['b-migrated', 'Rehearsal B', 'migrated'],
];

const cell = (v) => String(v ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const table = (header, rows) => [`| ${header.join(' | ')} |`, `| ${header.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`)].join('\n');
const sum = (obj) => Object.values(obj ?? {}).reduce((n, v) => n + (Number(v) || 0), 0);

/** Every commit the four results name must be the same, and known. Returns it. */
export const commonCommit = (results) => {
  const commits = new Set(results.map((r) => r.commit ?? null));
  if (commits.has(null)) throw new Error('A rehearsal result has no commit; rerun it with this version of the rehearsal runner (or REHEARSAL_COMMIT set).');
  if (commits.size !== 1) throw new Error(`The rehearsal results are from different commits (${[...commits].map((c) => String(c).slice(0, 12)).join(', ')}); rerun them at one staged commit.`);
  return [...commits][0];
};

const isRace = (row) => /\.race\d*$/.test(row.step);
const isPhoneSkip = (row) => row.outcome === 'gap' && /^Skipped: no player sign-in/.test(String(row.observed ?? ''));

/** Outcome counts of one race check, from the runner's recorded result; nothing else from `observed` is kept. */
export const raceCounts = (row) => {
  try {
    const r = JSON.parse(String(row.observed ?? '{}'));
    const outcomes = r && typeof r.outcomes === 'object' && r.outcomes ? r.outcomes : {};
    return {
      outcomes: Object.fromEntries(Object.entries(outcomes).map(([k, v]) => [k.slice(0, 40), Number(v) || 0])),
      disallowed: Number(r?.disallowed) || 0,
      serverErrors: Number(r?.serverErrors) || 0,
    };
  } catch {
    return { outcomes: {}, disallowed: 0, serverErrors: 0 };
  }
};

const rehearsalSection = (title, seed, result) => {
  const rows = result.rows ?? [];
  const t = result.totals ?? {};
  const lines = [`### ${title}, ${seed} data`, '', `**${(t.fail ?? 0) === 0 ? 'PASS' : 'FAIL'}**: ${t.pass ?? 0} pass, ${t.fail ?? 0} fail, ${t.warn ?? 0} warn, ${t.gap ?? 0} gap. ${result.races ?? '?'} runs per race.`, ''];
  lines.push(table(['Step', 'Expectation', 'Outcome', 'ms'], rows.filter((r) => !isRace(r) || r.outcome !== 'warn').map((r) => [r.step, r.expectation, isPhoneSkip(r) ? 'skipped (phone)' : r.outcome, r.ms ?? ''])));
  const races = rows.filter((r) => isRace(r) && r.outcome !== 'warn');
  if (races.length) {
    lines.push('', '**Race outcomes**', '');
    lines.push(
      table(
        ['Race', 'Outcome', 'Orderings seen (count)', 'Disallowed', 'Server errors', 'Both orderings'],
        races.map((r) => {
          const c = raceCounts(r);
          const both = !rows.some((w) => w.step === r.step && w.outcome === 'warn');
          return [r.step, r.outcome, Object.entries(c.outcomes).map(([k, v]) => `${k}: ${v}`).join(', ') || 'none', c.disallowed, c.serverErrors, both ? 'yes' : 'no (warn)'];
        }),
      ),
    );
  }
  const skipped = rows.filter(isPhoneSkip);
  lines.push('', `Skipped phone checks: ${skipped.length ? `${skipped.length} (${skipped.map((r) => r.step).join(', ')})` : 'none'}.`);
  return lines.join('\n');
};

/** sections.calendar.breaks from the transform: past counted by code, future listed by match id. Null when absent. */
const calendarBreaks = (report) => {
  const breaks = report.sections?.calendar?.breaks;
  if (!breaks || typeof breaks !== 'object') return null;
  const past = breaks.past && typeof breaks.past === 'object' ? Object.fromEntries(Object.entries(breaks.past).map(([k, v]) => [k, Number(v) || 0])) : {};
  const future = Array.isArray(breaks.future) ? breaks.future.map((b) => ({ matchId: String(b?.matchId ?? ''), code: String(b?.code ?? '') })) : [];
  return { past, future };
};

/** Why the report cannot read "pass": failed checks and required values that were not recorded. Empty when complete. */
export const incompleteReasons = ({ results, transform, parity, latency = [], manual = {} }) => {
  const reasons = [];
  for (const [key, title, seed] of RUNS) if ((results[key].totals?.fail ?? 0) > 0) reasons.push(`${title} ${seed} has ${results[key].totals.fail} fail`);
  if (!transform.ok) reasons.push('transform blocked');
  if (!parity.ok) reasons.push('parity failed');
  if (!calendarBreaks(transform)) reasons.push('calendar breaks not recorded');
  if (!latency.length) reasons.push('live score latency not recorded');
  else if (latencyRows(latency).some((r) => r[4] !== 'pass')) reasons.push('live score latency over the gate');
  const required = [
    ['table', 'staging table'],
    ['ranBy', 'run by'],
    ['calendarStaffDelayMs', 'calendar staff delay'],
    ['publicPageMs', 'public page time'],
    ['idleCost', 'idle cost'],
  ];
  for (const [field, label] of required) if (manual[field] === undefined || manual[field] === null) reasons.push(`${label} not recorded`);
  if (!Array.isArray(manual.reconciliations) || !manual.reconciliations.length) reasons.push('hand reconciliations not recorded');
  else if (manual.reconciliations.some((r) => !r.pass)) reasons.push('hand reconciliation differences');
  if (manual.publicPageMs !== undefined && Number(manual.publicPageMs) > GATES.publicPageMs) reasons.push('public page over the gate');
  if (manual.idleCost && !manual.idleCost.zero) reasons.push('staging idle cost not zero');
  return reasons;
};

const transformSection = (report) => {
  const outcomes = {};
  for (const byOutcome of Object.values(report.sourceByPattern ?? {})) for (const [k, v] of Object.entries(byOutcome)) outcomes[k] = (outcomes[k] ?? 0) + v;
  const people = report.sections?.people ?? {};
  const breaks = calendarBreaks(report);
  const lines = [
    `Result: **${report.ok ? 'PASS' : 'BLOCKED'}**. ${report.sourceDocs ?? 0} source documents, ${report.items ?? 0} items.`,
    '',
    table(['Measure', 'Count'], [
      ['mapped', outcomes.mapped ?? 0],
      ['merged', outcomes.merged ?? 0],
      ['rejected', outcomes.rejected ?? 0],
      ['warnings', sum(report.warningsByCode)],
      ['possible_duplicate (people)', Array.isArray(people.possible_duplicate) ? people.possible_duplicate.length : 0],
      ['past calendar breaks', breaks ? sum(breaks.past) : 'not in the transform report'],
      // Planner ruling: a future time with no court lands unplanned and is re-planned, not a blocking break.
      ['future calendar breaks', breaks ? breaks.future.filter((b) => b.code !== 'COURT_UNSET').length : 'not in the transform report'],
      ['matches to re-plan on the planner', breaks ? breaks.future.filter((b) => b.code === 'COURT_UNSET').length : 'not in the transform report'],
      ['blocking validation findings', (report.validation?.findings ?? []).filter((f) => f.blocking).length],
    ]),
  ];
  if (breaks) {
    const past = Object.entries(breaks.past);
    lines.push('', '**Past calendar breaks by code**', '', past.length ? table(['Code', 'Count'], past) : 'None.');
    lines.push('', '**Future calendar breaks**', '', breaks.future.length ? table(['Match', 'Code'], breaks.future.map((b) => [b.matchId, b.code])) : 'None.');
  }
  const rejects = Object.entries(report.rejectsByReason ?? {});
  lines.push('', '**Rejected by reason**', '', rejects.length ? table(['Reason', 'Count'], rejects) : 'None.');
  const warnings = Object.entries(report.warningsByCode ?? {});
  lines.push('', '**Warnings by code**', '', warnings.length ? table(['Code', 'Count'], warnings) : 'None.');
  return lines.join('\n');
};

const paritySection = (parity) => {
  const mismatches = parity.mismatches ?? [];
  const byCheck = {};
  for (const m of mismatches) byCheck[m.check] = (byCheck[m.check] ?? 0) + 1;
  return [
    `Result: **${parity.ok ? 'PASS' : 'FAIL'}**. ${parity.tournaments ?? 0} tournaments, ${parity.checks ?? 0} checks, ${mismatches.length} mismatches.`,
    '',
    table(['Check', 'Compared', 'Mismatches'], Object.entries(parity.checksByName ?? {}).map(([check, n]) => [check, n, byCheck[check] ?? 0])),
  ].join('\n');
};

/** p95 and max per measured surface from live-latency.mjs outputs, against the live score gate. */
export const latencyRows = (files) => {
  const rows = [];
  for (const { name, report } of files) {
    const surfaces = report.screens ? Object.entries(report.screens) : report.viewers ? [['viewers', report.viewers]] : [];
    for (const [surface, s] of surfaces) {
      const ok = Number(s.p95) < GATES.liveP95Ms && (s.max === undefined || Number(s.max) < GATES.liveMaxMs);
      rows.push([name, surface, s.p95 ?? '', s.max ?? '', ok ? 'pass' : 'fail']);
    }
  }
  return rows;
};

export const buildReport = ({ results, transform, parity, latency = [], manual = {}, date }) => {
  const commit = commonCommit(RUNS.map(([key]) => results[key]));
  const recon = Array.isArray(manual.reconciliations) ? manual.reconciliations : [];
  const owners = manual.owners ?? {};
  const gaps = [];
  for (const [key, title, seed] of RUNS) {
    for (const r of results[key].rows ?? []) {
      if (r.outcome === 'gap' && !isPhoneSkip(r)) gaps.push([`${title} ${seed}`, r.step, r.expectation, owners[r.step] ?? 'unassigned']);
    }
  }
  const incomplete = incompleteReasons({ results, transform, parity, latency, manual });
  const out = [
    `# Acceptance report, ${String(commit).slice(0, 12)}`,
    '',
    table(['', ''], [
      ['Commit', commit],
      ['Date', date],
      ['Staging table', manual.table ?? 'not recorded'],
      ['Run by', manual.ranBy ?? 'not recorded'],
      ['Overall', incomplete.length ? `incomplete: ${incomplete.join('; ')}` : gaps.length ? 'pass, with open gaps' : 'pass'],
    ]),
    '',
    '## Transform',
    '',
    transformSection(transform),
    '',
    '## Parity',
    '',
    paritySection(parity),
    '',
    '## Hand reconciliations',
    '',
    recon.length ? table(['Reconciliation', 'Result', 'Differences'], recon.map((r) => [r.name, r.pass ? 'pass' : 'differences', r.pass ? '' : r.differences ?? ''])) : 'Not recorded.',
    '',
    '## Rehearsals',
    '',
    ...RUNS.flatMap(([key, title, seed]) => [rehearsalSection(title, seed, results[key]), '']),
    FIXED_LINES.pastDayAttendance,
    '',
    '## Measured times against the gates',
    '',
    latency.length
      ? table(['Run', 'Surface', 'p95 ms', 'max ms', `Gate (p95 < ${GATES.liveP95Ms}, max < ${GATES.liveMaxMs})`], latencyRows(latency))
      : 'Live score latency: not recorded.',
    '',
    `Calendar staff delay: ${manual.calendarStaffDelayMs !== undefined ? `${manual.calendarStaffDelayMs} ms` : 'not recorded'}.`,
    `Public page: ${manual.publicPageMs !== undefined ? `${manual.publicPageMs} ms (gate ${GATES.publicPageMs} ms, ${Number(manual.publicPageMs) <= GATES.publicPageMs ? 'pass' : 'fail'})` : 'not recorded'}.`,
    '',
    '## Idle cost',
    '',
    manual.idleCost ? `Staging idle: ${manual.idleCost.zero ? 'zero' : 'NOT zero'}${manual.idleCost.note ? ` (${manual.idleCost.note})` : ''}.` : 'Not recorded.',
    '',
    '## Open gaps',
    '',
    gaps.length ? table(['Run', 'Step', 'What is missing', 'Owner'], gaps) : 'None.',
    '',
    '## Go-live reminders',
    '',
    ...FIXED_LINES.reminders.map((r) => `- ${r}`),
    '',
  ];
  return { commit, markdown: out.join('\n') };
};

const readJson = async (file) => {
  const target = existsSync(file) && statSync(file).isDirectory() ? path.join(file, 'result.json') : file;
  return JSON.parse(await readFile(target, 'utf8'));
};

/** Real path of a path that may not exist yet. */
const realPathOf = (target) => {
  const rest = [];
  let dir = path.resolve(target);
  while (!existsSync(dir) && path.dirname(dir) !== dir) {
    rest.unshift(path.basename(dir));
    dir = path.dirname(dir);
  }
  return path.join(realpathSync(dir), ...rest);
};

const repoRoot = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'));

export const assertOutsideRepo = (out, root = repoRoot) => {
  const real = realPathOf(out);
  if (real === root || real.startsWith(`${root}${path.sep}`)) throw new Error('--out must be outside the repository (the report goes to the project files, never into git)');
  return real;
};

const parseArgs = (argv) => {
  const args = { latency: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i].replace(/^--/, '');
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`--${key} needs a value`);
    if (key === 'latency') args.latency.push(value);
    else args[key] = value;
    i += 1;
  }
  return args;
};

export const main = async (argv) => {
  const args = parseArgs(argv);
  for (const flag of ['out', 'transform', 'parity', ...RUNS.map(([key]) => key)]) if (!args[flag]) throw new Error(`--${flag} is required`);
  const out = assertOutsideRepo(args.out);
  const results = Object.fromEntries(await Promise.all(RUNS.map(async ([key]) => [key, await readJson(args[key])])));
  const { commit, markdown } = buildReport({
    results,
    transform: await readJson(args.transform),
    parity: await readJson(args.parity),
    latency: await Promise.all(args.latency.map(async (f) => ({ name: path.basename(f, '.json'), report: await readJson(f) }))),
    manual: args.manual ? await readJson(args.manual) : {},
    date: args.date ?? new Date().toISOString().slice(0, 10),
  });
  await mkdir(out, { recursive: true });
  const file = path.join(out, `acceptance-${String(commit).slice(0, 12)}.md`);
  await writeFile(file, markdown);
  console.log(`acceptance report -> ${file}`);
  return file;
};

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((err) => {
    console.error('acceptance-report failed:', err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
