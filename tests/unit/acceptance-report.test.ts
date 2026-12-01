// @vitest-environment node
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ReportInput } from '../../scripts/testing/acceptance-report.mjs';
import type { StepRow } from '../../scripts/testing/rehearsal-runner.mjs';
import { assertOutsideRepo, buildReport, commonCommit, FIXED_LINES, incompleteReasons, latencyRows, main, raceCounts } from '../../scripts/testing/acceptance-report.mjs';

const COMMIT = '0123456789abcdef0123456789abcdef01234567';
const SECRET = 'jane.player@example.com +1 555 0100';

const raceObserved = JSON.stringify({ ok: true, outcomes: { first: 6, second: 4 }, disallowed: 0, serverErrors: 0, examples: [SECRET], bothOrderings: true });

type Result = ReportInput['results']['a-fresh'];

const rows: StepRow[] = [
  { step: '1.1', expectation: 'League books a court', observed: `{"status":201,"email":"${SECRET}"}`, outcome: 'pass', ms: 12 },
  { step: '1.race', expectation: 'one wins', observed: raceObserved, outcome: 'pass', ms: null },
  { step: '2.player', expectation: "Eli's phone", observed: 'Skipped: no player sign-in for Eli (tokens JSON ...).', outcome: 'gap', ms: null },
  { step: '5.race', expectation: 'Correction and close together', observed: 'not built', outcome: 'gap', ms: null },
  { step: '5.race2', expectation: 'Two closes together', observed: JSON.stringify({ outcomes: { one: 10 }, disallowed: 0, serverErrors: 0 }), outcome: 'pass', ms: null },
  { step: '5.race2', expectation: 'both orderings seen', observed: '{"one":10}', outcome: 'warn', ms: null },
];

const result = (overrides: Partial<Result> = {}): Result => ({
  commit: COMMIT,
  rehearsal: 'Rehearsal B',
  seed: 'fresh',
  races: 10,
  totals: { pass: 3, fail: 0, warn: 0, gap: 2 },
  rows,
  ...overrides,
});

const results = () => ({ 'a-fresh': result(), 'a-migrated': result(), 'b-fresh': result(), 'b-migrated': result() });

const transform = {
  ok: true,
  sourceDocs: 40,
  items: 120,
  sourceByPattern: { players: { mapped: 10, merged: 2 }, matches: { mapped: 20, rejected: 1 } },
  warningsByCode: { court_renamed: 3 },
  rejectsByReason: { missing_category: 1 },
  sections: { people: { possible_duplicate: [{ a: 'u1', b: 'u2', name: 'Jane Player' }] } },
  validation: { findings: [{ blocking: true }, { blocking: false }] },
};

const parity = { ok: true, tournaments: 2, checks: 8, checksByName: { standings: 4, brackets: 4 }, mismatches: [] };

describe('acceptance report (spec 07 section 7)', () => {
  it('needs the four results to name one known commit', () => {
    expect(commonCommit([{ commit: COMMIT }, { commit: COMMIT }])).toBe(COMMIT);
    expect(() => commonCommit([{ commit: COMMIT }, { commit: 'ffff' }])).toThrow(/different commits/);
    expect(() => commonCommit([{ commit: COMMIT }, {}])).toThrow(/no commit/);
    expect(() => buildReport({ results: { ...results(), 'b-migrated': result({ commit: 'other' }) }, transform, parity, date: '2026-12-01' })).toThrow(/different commits/);
  });

  it('keeps only outcome counts from a race row', () => {
    expect(raceCounts({ observed: raceObserved })).toEqual({ outcomes: { first: 6, second: 4 }, disallowed: 0, serverErrors: 0 });
    expect(raceCounts({ observed: 'error: boom' })).toEqual({ outcomes: {}, disallowed: 0, serverErrors: 0 });
  });

  it('writes the section 7 layout with counts, ruled lines, phone skips and owned gaps, and nothing observed', () => {
    const { commit, markdown } = buildReport({ results: results(), transform, parity, manual: { owners: { '5.race': 'builder' } }, date: '2026-12-01' });
    expect(commit).toBe(COMMIT);
    expect(markdown).toContain('# Acceptance report, 0123456789ab');
    for (const heading of ['## Transform', '## Parity', '## Hand reconciliations', '## Rehearsals', '## Measured times against the gates', '## Idle cost', '## Open gaps', '## Go-live reminders']) {
      expect(markdown).toContain(heading);
    }
    expect(markdown).toContain('| mapped | 30 |');
    expect(markdown).toContain('| possible_duplicate (people) | 1 |');
    expect(markdown).toContain('| blocking validation findings | 1 |');
    expect(markdown).toContain('| past calendar breaks | not in the transform report |');
    expect(markdown).toContain('| 1.race | pass | first: 6, second: 4 | 0 | 0 | yes |');
    expect(markdown).toContain('| 5.race2 | pass | one: 10 | 0 | 0 | no (warn) |');
    expect(markdown).toContain('| 2.player | Eli\'s phone | skipped (phone) |');
    expect(markdown).toContain('Skipped phone checks: 1 (2.player).');
    expect(markdown).toContain(FIXED_LINES.pastDayAttendance);
    expect(markdown).toContain('| Rehearsal A fresh | 5.race | Correction and close together | builder |');
    expect(markdown).not.toContain('| 2.player | Eli\'s phone | unassigned');
    expect(markdown).toContain('Overall | incomplete: calendar breaks not recorded; live score latency not recorded; staging table not recorded');
    expect(markdown).toContain('Live score latency: not recorded.');
    expect(markdown).toContain('Reset the admin and organizer passwords');
    expect(markdown).not.toContain('example.com');
    expect(markdown).not.toContain('555');
    expect(markdown).not.toContain('Jane Player');
    expect(markdown).not.toContain('not built');
  });

  it('reads pass only when every check passed and every required value is recorded', () => {
    const calendarTransform = { ...transform, sections: { ...transform.sections, calendar: { breaks: { past: { court_missing: 2 }, future: [{ matchId: 'm7', code: 'slot_conflict' }, { matchId: 'm8', code: 'COURT_UNSET' }] } } } };
    const latency = [{ name: 'screens', report: { screens: { tv: { p95: 900, max: 2100 } } } }];
    const manual = { table: 'courtmastr-staging', ranBy: 'verifier', calendarStaffDelayMs: 800, publicPageMs: 1200, idleCost: { zero: true }, reconciliations: [{ name: 'standings', pass: true }] };
    const complete = { results: results(), transform: calendarTransform, parity, latency, manual };
    expect(incompleteReasons(complete)).toEqual([]);
    const { markdown } = buildReport({ ...complete, date: 'd' });
    expect(markdown).toContain('| Overall | pass, with open gaps |');
    expect(markdown).toContain('| past calendar breaks | 2 |');
    expect(markdown).toContain('| court_missing | 2 |');
    expect(markdown).toContain('| m7 | slot_conflict |');
    expect(markdown).toContain('| future calendar breaks | 1 |');
    expect(markdown).toContain('| matches to re-plan on the planner | 1 |');

    const failed = { ...results(), 'a-migrated': result({ totals: { pass: 2, fail: 1, warn: 0, gap: 0 } }) };
    expect(incompleteReasons({ ...complete, results: failed })).toEqual(['Rehearsal A migrated has 1 fail']);
    expect(incompleteReasons({ ...complete, transform: { ...calendarTransform, ok: false } })).toEqual(['transform blocked']);
    expect(incompleteReasons({ ...complete, manual: { ...manual, ranBy: undefined, idleCost: { zero: false } } })).toEqual(['run by not recorded', 'staging idle cost not zero']);
    expect(incompleteReasons({ ...complete, latency: [{ name: 'v', report: { viewers: { p95: 2500 } } }] })).toEqual(['live score latency over the gate']);
  });

  it('checks live latency against the gate', () => {
    const rows = latencyRows([
      { name: 'screens', report: { screens: { tv: { p95: 900, max: 2100 }, overlay: { p95: 2500, max: 3000 } } } },
      { name: 'viewers', report: { viewers: { p95: 1200, max: 6000 } } },
    ]);
    expect(rows).toEqual([
      ['screens', 'tv', 900, 2100, 'pass'],
      ['screens', 'overlay', 2500, 3000, 'fail'],
      ['viewers', 'viewers', 1200, 6000, 'fail'],
    ]);
  });

  it('refuses an output folder inside the repository', async () => {
    expect(() => assertOutsideRepo(path.join(process.cwd(), 'reports', 'new'))).toThrow(/outside the repository/);
    const outside = await mkdtemp(path.join(tmpdir(), 'acceptance-'));
    expect(assertOutsideRepo(path.join(outside, 'x'))).toContain('x');
  });

  it('reads the inputs from files and folders and writes acceptance-<commit>.md', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'acceptance-in-'));
    const args: string[] = [];
    for (const [key, value] of Object.entries(results())) {
      await mkdir(path.join(dir, key));
      await writeFile(path.join(dir, key, 'result.json'), JSON.stringify(value));
      args.push(`--${key}`, path.join(dir, key));
    }
    await writeFile(path.join(dir, 'transform.json'), JSON.stringify(transform));
    await writeFile(path.join(dir, 'parity.json'), JSON.stringify(parity));
    const out = path.join(dir, 'out');
    const file = await main([...args, '--transform', path.join(dir, 'transform.json'), '--parity', path.join(dir, 'parity.json'), '--out', out, '--date', '2026-12-01']);
    expect(path.basename(file)).toBe('acceptance-0123456789ab.md');
    expect(await readFile(file, 'utf8')).toContain('| Date | 2026-12-01 |');
    await expect(main([...args, '--out', out])).rejects.toThrow(/--transform is required/);
  });
});
