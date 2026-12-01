// @vitest-environment node
// Static guard for the one release function (competition core, slice 2a): every write that frees or takes a court's
// `currentMatch`/`onDeck` or a person claim lives in matches/floor.ts, and every command that releases goes through
// Floor.release (directly, or via releaseHeld / releaseStale, which call it). Adding a release path elsewhere fails
// here; adding a new releasing command means adding it to RELEASE_PATHS on purpose.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(__dirname, '..', 'src');
const FLOOR = 'matches/floor.ts';

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith('.ts') && !path.endsWith('.gen.ts') ? [path] : [];
  });
const sources = files(SRC).map((path) => ({ file: relative(SRC, path).split('\\').join('/'), text: readFileSync(path, 'utf8') }));

/** Each releasing command, the file it lives in, and the release call it makes. */
const RELEASE_PATHS: readonly { command: string; file: string; via: RegExp }[] = [
  { command: 'completeMatch / recordWalkover / scoring completion (with on-deck promotion)', file: 'matches/commands.ts', via: /floor\.release\(matchId, \{ finish: \{ played \}, promote: true \}\)/ },
  { command: 'courts released by bracket sync on completion', file: 'matches/commands.ts', via: /floor\.release\(r\.apiMatchId, \{ promote: false \}\)/ },
  { command: 'startMatch (moving off another court)', file: 'matches/floor.ts', via: /this\.release\(matchId, \{ promote: false \}\)/ },
  { command: 'undoCourtCall', file: 'matches/court-calls.ts', via: /floor\.release\(matchId, \{ promote: false \}\)/ },
  { command: 'replaceCourtCall (the replaced match)', file: 'matches/floor.ts', via: /this\.release\(onDeck, \{ promote: false \}\)/ },
  { command: 'unassignMatchCourt', file: 'matches/courts.ts', via: /floor\.release\(/ },
  { command: 'releaseCourt (match held, or stale court field)', file: 'matches/courts.ts', via: /floor\.releaseStale\(/ },
  { command: 'releaseCourt (a match in progress keeps playing and keeps its claims)', file: 'matches/courts.ts', via: /floor\.vacate\(ms\.apiMatchId\)/ },
  { command: 'delayMatch', file: 'matches/queue.ts', via: /floor\?\.release\(matchId, \{ promote: false \}\)/ },
  { command: 'correctMatchResult / resetMatch', file: 'matches/corrections.ts', via: /releaseHeld\(/ },
  { command: 'bracket delete / regenerate / pool regeneration / elimination regeneration', file: 'matches/bracket-service.ts', via: /releaseHeld\(/ },
  { command: 'consistency repair (stale court fields)', file: 'matches/consistency.ts', via: /floor\.releaseStale\(/ },
];

describe('the one release function', () => {
  it('writes court currentMatch/onDeck only in matches/floor.ts', () => {
    const writes = /REMOVE[^'"`]*\b(currentMatch|onDeck)\b|\b(currentMatch|onDeck)\s*=\s*[:$]/;
    expect(sources.filter((s) => s.file !== FLOOR && writes.test(s.text)).map((s) => s.file)).toEqual([]);
  });

  it('writes person claims only in matches/floor.ts (others may only read or condition-check them)', () => {
    const offenders = sources.filter((s) => s.file !== FLOOR && s.file !== 'data/keys.ts' && /keys\.personClaim\(|['"`]CLAIM#/.test(s.text)).map((s) => s.file);
    expect(offenders).toEqual([]);
    // claimKey is exported for condition checks; nobody but the floor may put, update or delete with it.
    // Every use of claimKey outside the floor is a condition check: no put, update, delete, spread or alias.
    for (const s of sources.filter((x) => x.file !== FLOOR && /import \{[^}]*\bclaimKey\b[^}]*\} from '[./]*(matches\/)?floor'/.test(x.text))) {
      const uses = s.text.match(/\bclaimKey\(/g)?.length ?? 0;
      const checks = s.text.match(/conditionCheck\(\s*claimKey\(/g)?.length ?? 0;
      expect(uses, `${s.file}: claimKey used outside tx.conditionCheck`).toBe(checks);
    }
    // A claim item is built (put) only by the floor.
    expect(sources.filter((s) => s.file !== FLOOR && /['"`]PersonClaim['"`]/.test(s.text)).map((s) => s.file)).toEqual([]);
  });

  it('writes the floor fields of a MatchState (courtId, calledCourtId, personIds) only through the floor', () => {
    // Update expressions that set or remove the fields directly; whole-record writes take them from Floor.recordOf.
    const direct = /\b(SET|REMOVE)\b[^'"`\n]*\b(courtId|calledCourtId|personIds)\b/;
    expect(sources.filter((s) => s.file !== FLOOR && direct.test(s.text)).map((s) => s.file)).toEqual([]);
    expect(sources.filter((s) => s.file !== FLOOR && s.file !== 'matches/match-state.ts' && /\bpersonIds:\s*[^\s]/.test(s.text) && !/personIds: readonly/.test(s.text)).map((s) => s.file)).toEqual([]);
  });

  it('every releasing command goes through Floor.release', () => {
    for (const path of RELEASE_PATHS) {
      const source = sources.find((s) => s.file === path.file);
      expect(source, path.file).toBeDefined();
      expect(source?.text, `${path.command} in ${path.file}`).toMatch(path.via);
    }
    // releaseHeld and releaseStale are thin: both end in Floor.release / the floor's own condition, nothing else.
    const floor = sources.find((s) => s.file === FLOOR)?.text ?? '';
    expect(floor).toMatch(/export const releaseHeld[\s\S]*?floor\.release\(ms\.apiMatchId, \{ promote: false \}\)/);
    // No other module calls the release helpers: a new caller must be listed above.
    const callers = sources.filter((s) => s.file !== FLOOR && /\b(floor\??\.release|floor\.releaseStale|releaseHeld)\(/.test(s.text)).map((s) => s.file).sort();
    expect(callers).toEqual([...new Set(RELEASE_PATHS.map((p) => p.file).filter((f) => f !== FLOOR))].sort());
  });
});
